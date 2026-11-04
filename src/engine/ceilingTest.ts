/**
 * CEILING TEST (offline, one-off): does the done check improve when it sees FULL context
 * (raw agent summary, raw tool results, raw first prompt) instead of the redacted version?
 * Both variants score the SAME items; the paired difference estimates the redaction cost.
 *
 * PRIVACY: full context lives in memory only and is sent to the model only by the CLI behind an
 * explicit flag. Nothing here writes or logs text. The report holds numbers only. Never wire this
 * (or DoneCheckDetector's `unredacted` mode) into the daemon or product path.
 *
 * Protocol: rolling, time-ordered, no leakage, as splitBacktest (rules refit cadence, cold-start
 * skip, pool updated after each session). Items = every evaluated result-objection plus a seeded
 * random sample of evaluated accepts. NOTE the base rate is therefore inflated by sampling (about
 * 0.3, not the real ~6%), so AP is NOT comparable to earlier backtest runs.
 */
import type { Decision, Rule } from "../shared/schema.js";
import type { DecisionFull } from "../ingest/decisions.js";
import type { LlmClient } from "./llm.js";
import { extractRules } from "./rules.js";
import { mulberry32 } from "./backtest.js";
import { redirectionsFor, summarizeGoal } from "./objection.js";
import { DoneCheckDetector, selectActiveRules } from "./doneCheck.js";
import { judgeSameIntent, type JudgeVerdict } from "./judge.js";
import { objectionGroup } from "./groups.js";
import { averagePrecision, byTs, f2, verdictOf, type Interval } from "./detectionBacktest.js";
import type { SplitSession } from "./splitBacktest.js";

export type CeilingSession = SplitSession & { full?: Record<string, DecisionFull> };

export interface CeilingDeps {
  llm: LlmClient;
  seed?: number;
  acceptSample?: number;
  minTrainDecisions?: number;
  refitEvery?: number;
  bootstrapIters?: number;
  concurrency?: number;
  onProgress?: (p: { phase: string; done: number; total: number }) => void;
}

export interface VariantStats {
  prAuc: number;
  rocAuc: number;
  randomAp: number;
  meanPObjectPositives: number;
  meanPObjectNegatives: number;
  complaintSame: number;
  complaintTotal: number;
  failures: number;
}

export interface CeilingReport {
  sessionsEvaluated: number;
  sessionsWithItems: number;
  sessionsSkippedColdStart: number;
  items: number;
  positives: number;
  negatives: number;
  acceptCandidates: number;
  acceptsSampled: number;
  missingFull: number;
  baseRate: number;
  redacted: VariantStats;
  unredacted: VariantStats;
  delta: { ap: number; rocAuc: number; apCi: Interval | null; rocAucCi: Interval | null };
  llmCalls: { rules: number; goal: number; scoreRedacted: number; scoreUnredacted: number; judge: number; total: number };
  caveats: string[];
}

/** ROC-AUC via Mann-Whitney; ties count 0.5. NaN when there are no positives or no negatives. */
export function rocAuc(items: Array<{ score: number; y: 0 | 1 }>): number {
  const pos = items.filter((i) => i.y === 1);
  const neg = items.filter((i) => i.y === 0);
  if (!pos.length || !neg.length) return NaN;
  let w = 0;
  for (const p of pos) for (const n of neg) w += p.score > n.score ? 1 : p.score === n.score ? 0.5 : 0;
  return w / (pos.length * neg.length);
}

interface Prepared {
  s: number; // evaluated-session index
  sess: CeilingSession;
  d: Decision;
  y: 0 | 1;
  earlier: Decision[];
  rules: Rule[];
  baseRate?: number;
  full: DecisionFull;
  complaint: string;
}

function shuffleSeeded<T>(xs: T[], seed: number): T[] {
  const rng = mulberry32(seed);
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

async function pool<T>(n: number, concurrency: number, fn: (k: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(n);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < n) {
      const k = next++;
      out[k] = await fn(k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), n) }, worker));
  return out;
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export async function runCeilingTest(sessionsIn: CeilingSession[], deps: CeilingDeps): Promise<CeilingReport> {
  const minTrain = deps.minTrainDecisions ?? 20;
  const refitEvery = deps.refitEvery ?? 40;
  const sampleN = deps.acceptSample ?? 30;
  const iters = deps.bootstrapIters ?? 1000;
  const seed = deps.seed ?? 20260101;
  const concurrency = deps.concurrency ?? 6;

  const calls = { rules: 0, goal: 0, scoreRedacted: 0, scoreUnredacted: 0, judge: 0 };
  const counting = (k: keyof typeof calls): LlmClient => ({
    complete: (a) => {
      calls[k]++;
      return deps.llm.complete(a);
    },
  });
  const detA = new DoneCheckDetector(counting("scoreRedacted"), { rethrow: true });
  const detB = new DoneCheckDetector(counting("scoreUnredacted"), { rethrow: true, unredacted: true });

  const sessions = sessionsIn
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.startedAt < b.x.startedAt ? -1 : a.x.startedAt > b.x.startedAt ? 1 : a.i - b.i))
    .map((o) => o.x);

  // Phase 1: walk time-ordered, refit rules, collect candidates with frozen inputs.
  const trainPool: Decision[] = [];
  let rules: Rule[] = [];
  let fitSize = -1;
  let evalSessions = 0;
  let skipped = 0;
  let missingFull = 0;
  const results: Prepared[] = [];
  const accepts: Prepared[] = [];

  for (const sess of sessions) {
    const ordered = sess.decisions.slice().sort(byTs);
    if (trainPool.length >= minTrain) {
      if (fitSize < 0 || trainPool.length - fitSize >= refitEvery) {
        const snapshot = trainPool.slice();
        rules = await extractRules(snapshot, counting("rules"));
        fitSize = snapshot.length;
      }
      const sIdx = evalSessions++;
      let n = 0;
      let pos = 0;
      for (const p of trainPool) {
        if (!verdictOf(p)) continue;
        const g = objectionGroup(p);
        if (g === "none" || g === "result") {
          n++;
          if (g === "result") pos++;
        }
      }
      const baseRate = n ? pos / n : undefined;
      ordered.forEach((d, j) => {
        const v = verdictOf(d);
        if (!v) return;
        const g = objectionGroup(d);
        const isResult = g === "result";
        const isAccept = g === "none" && v === "accept";
        if (!isResult && !isAccept) return;
        const full = sess.full?.[d.id];
        if (!full) {
          missingFull++;
          return;
        }
        const ctx = sess.context[d.id];
        const prep: Prepared = {
          s: sIdx,
          sess,
          d,
          y: isResult ? 1 : 0,
          earlier: ordered.slice(0, j),
          rules,
          ...(baseRate !== undefined ? { baseRate } : {}),
          full,
          complaint: isResult ? (ctx?.userText ?? "") || (d.chosen ?? "") : "",
        };
        (isResult ? results : accepts).push(prep);
      });
    } else skipped++;
    for (const d of ordered) if (Number.isFinite(Date.parse(d.timestamp))) trainPool.push(d);
  }

  const sampled = shuffleSeeded(accepts, seed).slice(0, sampleN);
  const itemsAll = [...results, ...sampled].sort((a, b) => a.s - b.s || byTs(a.d, b.d));

  // Goal summaries only for sessions that have items.
  const goalBySession = new Map<CeilingSession, string>();
  for (const it of itemsAll) goalBySession.set(it.sess, "");
  const gSessions = [...goalBySession.keys()];
  const goals = await pool(gSessions.length, concurrency, (k) => summarizeGoal(counting("goal"), gSessions[k]!.firstPrompt));
  gSessions.forEach((s, k) => goalBySession.set(s, goals[k]!));

  // Phase 2: score each item twice.
  type Scored = { it: Prepared; a?: { p: number; obj?: string }; b?: { p: number; obj?: string } };
  let done = 0;
  const failures = { a: 0, b: 0 };
  const scored: Scored[] = await pool(itemsAll.length, concurrency, async (k) => {
    const it = itemsAll[k]!;
    const ctx = it.sess.context[it.d.id];
    const goal = goalBySession.get(it.sess) ?? "unknown goal";
    const common = {
      redirections: redirectionsFor(it.earlier),
      context: it.d.context,
      ...(it.baseRate !== undefined ? { baseRate: it.baseRate } : {}),
    };
    const ev = { rules: selectActiveRules(it.rules, it.d.context.repo) };
    const inA = { ...common, goal, agentSummary: ctx?.agentSummary ?? "", toolResults: ctx?.lastToolResults ?? [] };
    const inB = {
      ...common,
      goal: it.full.goalFull || goal,
      agentSummary: it.full.agentSummaryFull,
      toolResults: it.full.toolResultsFull.map((r) => ({ ok: r.ok, snippet: r.text })),
    };
    const out: Scored = { it };
    const [ra, rb] = await Promise.allSettled([detA.score(inA, ev), detB.score(inB, ev)]);
    if (ra.status === "fulfilled") out.a = { p: ra.value.pObject, ...(ra.value.objection ? { obj: ra.value.objection } : {}) };
    else failures.a++;
    if (rb.status === "fulfilled") out.b = { p: rb.value.pObject, ...(rb.value.objection ? { obj: rb.value.objection } : {}) };
    else failures.b++;
    deps.onProgress?.({ phase: "scoring", done: ++done, total: itemsAll.length });
    return out;
  });

  // Paired: keep only items where both variants succeeded.
  const both = scored.filter((x): x is Scored & { a: { p: number; obj?: string }; b: { p: number; obj?: string } } => !!x.a && !!x.b);
  const itemsA = both.map((x) => ({ s: x.it.s, y: x.it.y, score: x.a.p }));
  const itemsB = both.map((x) => ({ s: x.it.s, y: x.it.y, score: x.b.p }));

  // Complaint matching on positives, both variants.
  const posIdx = both.map((x, k) => (x.it.y === 1 ? k : -1)).filter((k) => k >= 0);
  const judge = async (v: "a" | "b"): Promise<JudgeVerdict[]> =>
    pool(posIdx.length, concurrency, async (k) => {
      const x = both[posIdx[k]!]!;
      const obj = x[v].obj;
      return obj ? judgeSameIntent(counting("judge"), obj, x.it.complaint) : "different";
    });
  const [jA, jB] = [await judge("a"), await judge("b")];

  const stats = (items: typeof itemsA, js: JudgeVerdict[], fails: number): VariantStats => ({
    prAuc: averagePrecision(items),
    rocAuc: rocAuc(items),
    randomAp: items.length ? items.filter((i) => i.y === 1).length / items.length : NaN,
    meanPObjectPositives: mean(items.filter((i) => i.y === 1).map((i) => i.score)),
    meanPObjectNegatives: mean(items.filter((i) => i.y === 0).map((i) => i.score)),
    complaintSame: js.filter((v) => v === "same").length,
    complaintTotal: js.length,
    failures: fails,
  });
  const A = stats(itemsA, jA, failures.a);
  const B = stats(itemsB, jB, failures.b);

  // Session-clustered paired bootstrap.
  const sessIds = [...new Set(both.map((x) => x.it.s))];
  const bySess = new Map<number, number[]>();
  both.forEach((x, k) => bySess.set(x.it.s, [...(bySess.get(x.it.s) ?? []), k]));
  const rng = mulberry32(seed + 7);
  const dAp: number[] = [];
  const dRoc: number[] = [];
  for (let b = 0; b < iters && sessIds.length > 0; b++) {
    const idx: number[] = [];
    for (let k = 0; k < sessIds.length; k++) idx.push(...(bySess.get(sessIds[Math.floor(rng() * sessIds.length)]!) ?? []));
    const a = idx.map((i) => itemsA[i]!);
    const bb = idx.map((i) => itemsB[i]!);
    const ra = rocAuc(a);
    if (Number.isNaN(ra)) continue;
    dAp.push(averagePrecision(bb) - averagePrecision(a));
    dRoc.push(rocAuc(bb) - ra);
  }
  const ci = (xs: number[]): Interval | null => {
    if (xs.length < 2) return null;
    const s = xs.slice().sort((p, q) => p - q);
    const at = (q: number): number => s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))]!;
    return [at(0.025), at(0.975)];
  };

  const positives = itemsA.filter((i) => i.y === 1).length;
  const caveats = [
    `Base rate is inflated by sampling (${positives}/${itemsA.length}, not the real ~6%); AP is NOT comparable to the earlier backtest run. Compare variants only against each other and the random baseline.`,
    "Small n: few positives; AUC/AP and the paired differences are noisy and the bootstrap intervals are unreliable.",
    "Single run of a non-deterministic model; repeated runs will differ.",
    "Accept sample is drawn from evaluated sessions after the fact (in-sample selection of items), though each score uses only pre-decision context.",
    "Full-context secrets are masked only for obvious key formats (sk-/pk- keys, ghp_/xox/AKIA/AIza tokens, PEM private keys, password=/token=/api_key=/secret= values).",
    "Complaint matching uses an approximate Haiku judge on the truncated user complaint; identical for both variants.",
  ];
  if (failures.a + failures.b > 0) caveats.push(`Scoring failures (A ${failures.a}, B ${failures.b}); items failing either variant were excluded from both.`);
  if (missingFull > 0) caveats.push(`${missingFull} candidate decisions lacked full context and were skipped.`);

  return {
    sessionsEvaluated: evalSessions,
    sessionsWithItems: sessIds.length,
    sessionsSkippedColdStart: skipped,
    items: itemsA.length,
    positives,
    negatives: itemsA.length - positives,
    acceptCandidates: accepts.length,
    acceptsSampled: sampled.length,
    missingFull,
    baseRate: itemsA.length ? positives / itemsA.length : NaN,
    redacted: A,
    unredacted: B,
    delta: { ap: B.prAuc - A.prAuc, rocAuc: B.rocAuc - A.rocAuc, apCi: ci(dAp), rocAucCi: ci(dRoc) },
    llmCalls: { ...calls, total: calls.rules + calls.goal + calls.scoreRedacted + calls.scoreUnredacted + calls.judge },
    caveats,
  };
}

// Numbers only: never prints text from goals, summaries, tool results, or complaints.
const n2 = (x: number): string => (Number.isFinite(x) ? f2(x) : "n/a");
const ciS = (i: Interval | null): string => (i ? `[${f2(i[0])}, ${f2(i[1])}]` : "n/a");

export function formatCeilingReport(r: CeilingReport): string {
  const L: string[] = [];
  L.push("Done-check ceiling test: redacted (A) vs full unredacted context (B), same items");
  L.push(`Sessions: ${r.sessionsEvaluated} evaluated, ${r.sessionsWithItems} with items, ${r.sessionsSkippedColdStart} cold-start skipped`);
  L.push(
    `Items: ${r.items} (${r.positives} result-objections, ${r.negatives} sampled accepts of ${r.acceptCandidates} candidates); base rate ${n2(r.baseRate)} (inflated by sampling; NOT the real ~6%, AP not comparable to earlier run)`,
  );
  L.push("");
  const row = (name: string, v: VariantStats): string =>
    `  ${name}: PR-AUC ${n2(v.prAuc)} (random ${n2(v.randomAp)}), ROC-AUC ${n2(v.rocAuc)}, mean pObject pos ${n2(v.meanPObjectPositives)} / neg ${n2(v.meanPObjectNegatives)}, complaint same ${v.complaintSame}/${v.complaintTotal}, failures ${v.failures}`;
  L.push(row("A redacted  ", r.redacted));
  L.push(row("B unredacted", r.unredacted));
  L.push("");
  L.push("Paired difference (B - A), session-clustered bootstrap 95% CI");
  L.push(`  PR-AUC:  ${r.delta.ap >= 0 ? "+" : ""}${n2(r.delta.ap)} ${ciS(r.delta.apCi)}`);
  L.push(`  ROC-AUC: ${r.delta.rocAuc >= 0 ? "+" : ""}${n2(r.delta.rocAuc)} ${ciS(r.delta.rocAucCi)}`);
  L.push("");
  const c = r.llmCalls;
  L.push(`LLM calls: ${c.total} (rules ${c.rules}, goal ${c.goal}, score-A ${c.scoreRedacted}, score-B ${c.scoreUnredacted}, judge ${c.judge})`);
  L.push("");
  L.push("Caveats");
  for (const cv of r.caveats) L.push(`  - ${cv}`);
  return L.join("\n");
}
