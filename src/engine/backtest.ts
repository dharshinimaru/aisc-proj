/**
 * Rolling time-ordered backtest. Sessions are processed chronologically; for each session the
 * system learns from strictly EARLIER sessions only (rules + similar decisions), then predicts
 * that session's decisions. Scored structurally (see verdict.ts / scoring.ts):
 *  (a) accept vs reject of the agent's proposed action (exact), with reject recall/precision;
 *  (b) for actual rejects with a known `instead`, whether a Haiku judge says the predicted
 *      alternative has the same intent;
 *  (c) multiple-choice decisions, exact option label.
 * No combined number is reported.
 *
 * Pure and injectable (LlmClient is passed in). Privacy: the report holds counts and
 * aggregates only; no decision text is ever included in it.
 */
import type { Decision, DecisionType, Rule } from "../shared/schema.js";
import type { Evidence } from "../shared/contracts.js";
import type { LlmClient } from "./llm.js";
import { extractRules } from "./rules.js";
import { SonnetPredictor, type DetailedPrediction } from "./predictor.js";
import { judgeSameIntent, type Judge } from "./judge.js";
import { scoreDecision, type Scored } from "./scoring.js";
import { actualOutcome } from "./verdict.js";

const MAX_RULES = 8;
const MAX_SIMILAR = 5;
const HIGH_CONF = 0.9;

export interface Rate {
  total: number;
  hits: number;
  rate: number;
  /** Wilson interval, treats decisions as independent (too narrow here). */
  ci95: [number, number];
  /** Session-clustered bootstrap percentile interval (trust this one). */
  bootCi95: [number, number];
}

export interface SessionInput {
  sessionId: string;
  startedAt: string;
  decisions: Decision[];
}

export interface RollingReport {
  sessionsTotal: number;
  sessionsEvaluated: number;
  sessionsSkippedColdStart: number;
  refits: number;
  ruleCountAtEnd: number;
  /** Decisions with a known answer in evaluated sessions (attempted predictions). */
  evaluatedDecisions: number;
  verdictDecisions: number;
  choiceDecisions: number;
  errors: number;
  llmCalls: { rules: number; predict: number; judge: number; total: number };
  evaluatedRange: { from: string; to: string } | null;
  verdict: {
    accuracy: Rate;
    rejectRecall: Rate;
    rejectPrecision: Rate;
    byType: Record<DecisionType, Rate>;
    baselines: { alwaysAccept: number; alwaysReject: number; typePrior: number };
    highConfidence: { threshold: number; accuracy: Rate };
  };
  intent: { overall: Rate; whenPredictedReject: Rate; judgeErrors: number };
  choice: { accuracy: Rate };
  /** Verdict accuracy over 4 equal-count chunks of evaluated verdict decisions, in time order. */
  learningCurve: Array<{ accuracy: Rate; typePrior: number; from: string; to: string }>;
  caveats: string[];
}

export interface RollingDeps {
  llm: LlmClient;
  minTrainDecisions?: number;
  refitEvery?: number;
  concurrency?: number;
  judge?: Judge;
  bootstrapIters?: number;
  seed?: number;
  /** Called after each session (evaluated or skipped); counts only. */
  onProgress?: (p: { session: number; sessions: number; predictions: number }) => void;
  /** Called for every successful prediction, in memory only (used by audits; never persisted here). */
  onScored?: (e: { decision: Decision; predicted: DetailedPrediction }) => void;
}

const TYPES: DecisionType[] = [
  "library_choice",
  "scope",
  "file_placement",
  "ask_or_proceed",
  "destructive",
  "done_ness",
];

/** Wilson score interval at 95%. */
export function wilson(correct: number, total: number): [number, number] {
  if (total === 0) return [0, 0];
  const z = 1.96;
  const p = correct / total;
  const denom = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** Deterministic PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Wilson-only rate (bootCi95 left at [0,0]); used when no session structure exists. */
export const rate = (hits: number, total: number): Rate => ({
  total,
  hits,
  rate: total ? hits / total : 0,
  ci95: wilson(hits, total),
  bootCi95: [0, 0],
});

function ruleInScope(r: Rule, repo: string | undefined): boolean {
  if (!r.active) return false;
  if (r.scope.kind === "global") return true;
  if (r.scope.kind === "repo" || r.scope.kind === "repo_phase") return !!repo && r.scope.repo === repo;
  return false;
}

function buildEvidence(test: Decision, rules: Rule[], train: Decision[]): Evidence {
  const repo = test.context.repo;
  const ruleHits = rules
    .filter((r) => r.decisionType === test.type && ruleInScope(r, repo))
    .sort((a, b) => b.timesSeen - a.timesSeen)
    .slice(0, MAX_RULES);
  const sameType = train.filter((d) => d.type === test.type && d.chosen);
  const sameRepo = sameType.filter((d) => repo && d.context.repo === repo);
  const rest = sameType.filter((d) => !(repo && d.context.repo === repo));
  const byRecent = (a: Decision, b: Decision): number => (a.timestamp < b.timestamp ? 1 : -1);
  const similar = [...sameRepo.sort(byRecent), ...rest.sort(byRecent)].slice(0, MAX_SIMILAR);
  return { rules: ruleHits, similar };
}

function typePriors(train: Decision[]): Map<DecisionType, "accept" | "reject"> {
  const counts = new Map<DecisionType, { accept: number; reject: number }>();
  for (const d of train) {
    const o = actualOutcome(d);
    if (o.kind !== "verdict" || !d.signal) continue;
    const c = counts.get(d.type) ?? { accept: 0, reject: 0 };
    c[o.verdict]++;
    counts.set(d.type, c);
  }
  const out = new Map<DecisionType, "accept" | "reject">();
  for (const [t, c] of counts) out.set(t, c.reject > c.accept ? "reject" : "accept");
  return out;
}


interface Result {
  s: number; // evaluated-session index
  d: Decision;
  scored?: Scored;
  rawConfidence: number;
  prior: "accept" | "reject";
}

const rangeOf = (ts: string[]): { from: string; to: string } | null => {
  if (ts.length === 0) return null;
  const sorted = [...ts].sort();
  return { from: sorted[0]!.slice(0, 10), to: sorted[sorted.length - 1]!.slice(0, 10) };
};

/**
 * Learn from earlier sessions only, predict each later session. Sessions run sequentially
 * (a refit finishes before the next session starts); predictions within a session may run
 * concurrently.
 */
export async function runRollingBacktest(sessionsIn: SessionInput[], deps: RollingDeps): Promise<RollingReport> {
  const minTrain = deps.minTrainDecisions ?? 20;
  const refitEvery = deps.refitEvery ?? 40;
  const concurrency = Math.max(1, deps.concurrency ?? 6);
  const iters = deps.bootstrapIters ?? 1000;
  const seed = deps.seed ?? 20260101;

  let rulesCalls = 0;
  let predictCalls = 0;
  let judgeCalls = 0;
  const countingLlm: LlmClient = {
    complete: (a) => {
      rulesCalls++; // this client is only handed to extractRules
      return deps.llm.complete(a);
    },
  };
  const rawJudge: Judge = deps.judge ?? ((a, b) => judgeSameIntent(deps.llm, a, b));
  const judge: Judge = (a, b) => {
    judgeCalls++;
    return rawJudge(a, b);
  };
  const predictor = new SonnetPredictor(deps.llm, { rethrow: true });

  // Stable sort by start time; ties keep array order.
  const sessions = sessionsIn
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.startedAt < b.x.startedAt ? -1 : a.x.startedAt > b.x.startedAt ? 1 : a.i - b.i))
    .map((o) => o.x);

  const trainPool: Decision[] = [];
  let rules: Rule[] = [];
  let fitSize = -1; // trainPool size at last fit; -1 = never fitted
  let refits = 0;
  let evaluatedSessions = 0;
  let skipped = 0;
  const results: Result[] = [];

  for (let si = 0; si < sessions.length; si++) {
    const sess = sessions[si]!;
    if (trainPool.length >= minTrain) {
      if (fitSize < 0 || trainPool.length - fitSize >= refitEvery) {
        const snapshot = trainPool.slice();
        rules = await extractRules(snapshot, countingLlm);
        fitSize = snapshot.length;
        refits++;
      }
      const sIdx = evaluatedSessions++;
      const test = sess.decisions.filter((d) => d.chosen && d.signal);
      const priors = typePriors(trainPool);
      const poolView = trainPool; // not mutated until this session finishes
      const out: Result[] = new Array(test.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < test.length) {
          const i = next++;
          const d = test[i]!;
          const prior = priors.get(d.type) ?? "accept";
          try {
            // Only the question: chosen/signal are never passed to the predictor.
            const input = { type: d.type, context: d.context, options: d.options, proposed: d.proposed };
            predictCalls++;
            const p = await predictor.predictDetailed(input, buildEvidence(d, rules, poolView));
            out[i] = { s: sIdx, d, scored: await scoreDecision(d, p, judge), rawConfidence: p.rawConfidence, prior };
            deps.onScored?.({ decision: d, predicted: p });
          } catch {
            out[i] = { s: sIdx, d, rawConfidence: 0, prior };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, test.length) }, worker));
      results.push(...out);
    } else {
      skipped++;
    }
    for (const d of sess.decisions) if (Number.isFinite(Date.parse(d.timestamp))) trainPool.push(d);
    deps.onProgress?.({ session: si + 1, sessions: sessions.length, predictions: results.length });
  }

  // ─── Aggregate ───────────────────────────────────────────────────────
  const S = evaluatedSessions;
  const rng = mulberry32(seed);
  // Paired bootstrap: one set of session resamples shared by every metric.
  const draws: Int32Array[] = [];
  if (S > 0) {
    for (let b = 0; b < iters; b++) {
      const c = new Int32Array(S);
      for (let k = 0; k < S; k++) c[Math.floor(rng() * S)]!++;
      draws.push(c);
    }
  }

  /** Rate over `pool` where `inDenom` selects the denominator and `hit` the numerator. */
  const mk = (pool: Result[], inDenom: (r: Result) => boolean, hit: (r: Result) => boolean): Rate => {
    const hs = new Float64Array(S);
    const ts = new Float64Array(S);
    let hits = 0;
    let total = 0;
    for (const r of pool) {
      if (!inDenom(r)) continue;
      total++;
      ts[r.s]!++;
      if (hit(r)) {
        hits++;
        hs[r.s]!++;
      }
    }
    const base = rate(hits, total);
    if (total === 0) return base;
    const est: number[] = [];
    for (const c of draws) {
      let h = 0;
      let t = 0;
      for (let k = 0; k < S; k++) {
        h += c[k]! * hs[k]!;
        t += c[k]! * ts[k]!;
      }
      if (t > 0) est.push(h / t);
    }
    est.sort((a, b) => a - b);
    if (est.length) {
      base.bootCi95 = [est[Math.floor(0.025 * (est.length - 1))]!, est[Math.ceil(0.975 * (est.length - 1))]!];
    }
    return base;
  };

  type VR = Result & { scored: Extract<Scored, { kind: "verdict" }> };
  const isV = (r: Result): r is VR => r.scored?.kind === "verdict";
  const vr = results.filter(isV);
  const vOnly = (r: Result): boolean => isV(r);
  const correct = (r: Result): boolean => isV(r) && r.scored.verdictCorrect;
  const actualRej = (r: Result): boolean => isV(r) && r.scored.actual === "reject";
  const predRej = (r: Result): boolean => isV(r) && r.scored.predicted === "reject";
  const withIntent = (r: Result): boolean => isV(r) && r.scored.intent !== undefined;
  const same = (r: Result): boolean => isV(r) && r.scored.intent === "same";

  const byType = {} as Record<DecisionType, Rate>;
  for (const t of TYPES) byType[t] = mk(results, (r) => isV(r) && r.d.type === t, correct);

  const vtotal = vr.length;
  const frac = (xs: VR[], f: (r: VR) => boolean): number => (xs.length ? xs.filter(f).length / xs.length : 0);
  const baselines = {
    alwaysAccept: frac(vr, (r) => r.scored.actual === "accept"),
    alwaysReject: frac(vr, (r) => r.scored.actual === "reject"),
    typePrior: frac(vr, (r) => r.prior === r.scored.actual),
  };

  const accuracy = mk(results, vOnly, correct);
  const intentOverall = mk(results, withIntent, same);
  const intentPred = mk(results, (r) => withIntent(r) && predRej(r), same);
  const rejectRecall = mk(results, actualRej, predRej);
  const rejectPrecision = mk(results, predRej, actualRej);
  const choice = mk(results, (r) => r.scored?.kind === "choice", (r) => r.scored?.kind === "choice" && r.scored.correct);

  const learningCurve: RollingReport["learningCurve"] = [];
  if (vtotal > 0) {
    const chunks: VR[][] = [[], [], [], []];
    vr.forEach((r, i) => chunks[Math.min(3, Math.floor((i * 4) / vtotal))]!.push(r));
    for (const ch of chunks) {
      if (ch.length === 0) continue;
      const set = new Set(ch);
      const rg = rangeOf(ch.map((r) => r.d.timestamp));
      learningCurve.push({
        accuracy: mk(results, (r) => isV(r) && set.has(r), correct),
        typePrior: frac(ch, (r) => r.prior === r.scored.actual),
        from: rg?.from ?? "",
        to: rg?.to ?? "",
      });
    }
  }

  const errors = results.filter((r) => !r.scored).length;
  const judgeErrors = vr.filter((r) => r.scored.intent === "error").length;
  const llmCalls = { rules: rulesCalls, predict: predictCalls, judge: judgeCalls, total: rulesCalls + predictCalls + judgeCalls };

  const report: RollingReport = {
    sessionsTotal: sessions.length,
    sessionsEvaluated: S,
    sessionsSkippedColdStart: skipped,
    refits,
    ruleCountAtEnd: rules.length,
    evaluatedDecisions: results.length,
    verdictDecisions: vtotal,
    choiceDecisions: results.filter((r) => r.scored?.kind === "choice").length,
    errors,
    llmCalls,
    evaluatedRange: rangeOf(results.map((r) => r.d.timestamp)),
    verdict: {
      accuracy,
      rejectRecall,
      rejectPrecision,
      byType,
      baselines,
      highConfidence: { threshold: HIGH_CONF, accuracy: mk(results, (r) => isV(r) && r.rawConfidence >= HIGH_CONF, correct) },
    },
    intent: { overall: intentOverall, whenPredictedReject: intentPred, judgeErrors },
    choice: { accuracy: choice },
    learningCurve,
    caveats: [],
  };

  const c = report.caveats;
  c.push(
    `Rules are refit only after the training pool grows by ${refitEvery} decisions (first fit at ${minTrain}), so rules lag behind the newest history. This is conservative and never leaks.`,
  );
  if (skipped > 0) {
    c.push(`${skipped} early session(s) skipped as cold start (fewer than ${minTrain} earlier decisions); they still feed later training.`);
  }
  const small = (name: string, r: Rate): void => {
    if (r.total > 0 && r.total < 30) c.push(`${name}: small sample (n=${r.total}); treat as indicative only.`);
  };
  small("Accept/reject accuracy", accuracy);
  small("Reject recall", rejectRecall);
  small("Reject precision", rejectPrecision);
  small("Intent match (all rejects)", intentOverall);
  small("Intent match (predicted reject)", intentPred);
  small("Multiple-choice accuracy", choice);
  if (S > 0 && S < 10) c.push(`Only ${S} evaluated session(s); the session bootstrap interval is unreliable.`);
  if (errors > 0) c.push(`${errors} prediction(s) failed and were excluded from every metric.`);
  if (judgeErrors > 0) c.push(`${judgeErrors} intent judgment(s) failed and were counted as not matching.`);
  c.push("Rejects are the rare class: compare accuracy with always-accept and read recall/precision.");
  c.push("Intent match is judged by a model (Haiku) and is approximate.");
  c.push("Decisions within a session are correlated: trust the bootstrap CI (resamples whole sessions), not the Wilson CI.");
  return report;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const fmt = (r: Rate): string =>
  r.total
    ? `${r.hits}/${r.total} = ${pct(r.rate)}  bootstrap CI ${pct(r.bootCi95[0])} to ${pct(r.bootCi95[1])}  (Wilson ${pct(r.ci95[0])} to ${pct(r.ci95[1])})`
    : "n/a (no cases)";

export function formatReport(r: RollingReport): string {
  const L: string[] = [];
  L.push("Rolling backtest: each session predicted using only earlier sessions");
  L.push(
    `  Sessions: ${r.sessionsTotal} total, ${r.sessionsEvaluated} evaluated, ${r.sessionsSkippedColdStart} skipped (cold start)`,
  );
  L.push(`  Rule refits: ${r.refits}, rules at end: ${r.ruleCountAtEnd}`);
  L.push(
    `  Evaluated decisions: ${r.evaluatedDecisions} (${r.verdictDecisions} accept/reject, ${r.choiceDecisions} multiple-choice, ${r.errors} failed)` +
      (r.evaluatedRange ? `, ${r.evaluatedRange.from} to ${r.evaluatedRange.to}` : ""),
  );
  L.push(
    `  LLM calls: ${r.llmCalls.total} (rules ${r.llmCalls.rules}, predict ${r.llmCalls.predict}, judge ${r.llmCalls.judge})`,
  );
  L.push("  Intervals: trust the bootstrap CI (resamples sessions); Wilson assumes independence and is too narrow.");
  L.push("");
  L.push("Accept vs reject of the agent's proposed action:");
  L.push(`  Accuracy:         ${fmt(r.verdict.accuracy)}`);
  L.push(`  Reject recall:    ${fmt(r.verdict.rejectRecall)}`);
  L.push(`  Reject precision: ${fmt(r.verdict.rejectPrecision)}`);
  if (r.verdict.highConfidence.accuracy.total > 0) {
    L.push(`  At raw confidence >= ${r.verdict.highConfidence.threshold}: ${fmt(r.verdict.highConfidence.accuracy)}`);
  }
  L.push("  Baselines (same decisions):");
  L.push(`    personify       ${pct(r.verdict.accuracy.rate)}`);
  L.push(`    always accept   ${pct(r.verdict.baselines.alwaysAccept)}`);
  L.push(`    always reject   ${pct(r.verdict.baselines.alwaysReject)}`);
  L.push(`    type prior      ${pct(r.verdict.baselines.typePrior)}`);
  L.push("  By decision type (accuracy):");
  for (const [t, b] of Object.entries(r.verdict.byType)) {
    if (b.total) L.push(`    ${t.padEnd(16)} ${String(b.hits).padStart(4)}/${String(b.total).padEnd(4)} ${pct(b.rate)}  (bootstrap ${pct(b.bootCi95[0])} to ${pct(b.bootCi95[1])})`);
  }
  if (r.learningCurve.length) {
    L.push("");
    L.push("Learning curve (verdict accuracy by quarter of the timeline, oldest first):");
    r.learningCurve.forEach((q, i) => {
      L.push(
        `  Q${i + 1} ${q.from} to ${q.to}: ${q.accuracy.hits}/${q.accuracy.total} = ${pct(q.accuracy.rate)}  bootstrap ${pct(q.accuracy.bootCi95[0])} to ${pct(q.accuracy.bootCi95[1])}  (type prior ${pct(q.typePrior)})`,
      );
    });
  }
  L.push("");
  L.push("What the user wanted instead (actual rejects with a known alternative, judged by Haiku):");
  L.push(`  Same intent, all such rejects:        ${fmt(r.intent.overall)}`);
  L.push(`  Same intent, when predicted reject:   ${fmt(r.intent.whenPredictedReject)}`);
  L.push("");
  L.push("Multiple-choice questions (exact option):");
  L.push(`  Accuracy: ${fmt(r.choice.accuracy)}`);
  if (r.caveats.length) {
    L.push("");
    L.push("Caveats:");
    for (const c of r.caveats) L.push(`  - ${c}`);
  }
  return L.join("\n");
}
