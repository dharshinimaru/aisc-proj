/**
 * Detection backtest: evaluates ObjectionDetector as a detector of "the user would object".
 * Rolling and time-ordered with no leakage: for each session the detector sees only rules fit on
 * strictly earlier sessions, earlier-session rejects, and EARLIER decisions of the same session
 * (as redirections / similar rejects). The current decision's chosen/signal never enter the input.
 *
 * Ground truth y=1 iff actualOutcome is verdict 'reject', y=0 iff 'accept'; choice-kind decisions
 * are excluded. Primary metric is PR-AUC (average precision, ties as one threshold group).
 *
 * Privacy: the report holds counts and rates only; formatDetectionReport prints no decision text.
 */
import type { Decision, Rule } from "../shared/schema.js";
import type { LlmClient } from "./llm.js";
import { extractRules } from "./rules.js";
import { mulberry32 } from "./backtest.js";
import { ObjectionDetector, redirectionsFor, selectRules, similarRejects, summarizeGoal } from "./objection.js";
import { actualOutcome } from "./verdict.js";

export const TARGET_RECALL = 0.5;
export const TARGET_PRECISION = 0.3;

export interface DetectionSession {
  sessionId?: string;
  startedAt: string;
  decisions: Decision[];
  /** Raw first prompt. In memory only; only a Haiku one-sentence summary is ever used. */
  firstPrompt?: string;
  context: Record<string, { recentActions: string[] }>;
}

export interface DetectionDeps {
  llm: LlmClient;
  minTrainDecisions?: number;
  refitEvery?: number;
  concurrency?: number;
  bootstrapIters?: number;
  seed?: number;
  thresholds?: number[];
  onProgress?: (p: { session: number; sessions: number; scored: number }) => void;
}

export type Interval = [number, number];

export interface ThresholdRow {
  threshold: number;
  flagged: number;
  tp: number;
  precision: number; // 0 when nothing flagged
  recall: number;
  f1: number;
  precisionCi: Interval | null; // session-clustered bootstrap percentile
  recallCi: Interval | null;
}

export interface OperatingPoint {
  threshold: number;
  precision: number;
  recall: number;
  flagged: number;
}

export interface Analysis {
  n: number;
  positives: number;
  baseRate: number;
  ap: number;
  apCi: Interval | null;
  baselines: {
    randomAp: number; // simulated random scores (seeded)
    randomApAnalytic: number; // = base rate
    typePriorAp: number;
    typePriorApCi: Interval | null;
    apMinusTypePriorCi: Interval | null;
    alwaysFlag: { precision: number; recall: number };
  };
  table: ThresholdRow[];
  /** Highest recall among thresholds with precision >= TARGET_PRECISION, if any. */
  bestAtPrecision: OperatingPoint | null;
  targetMet: boolean;
  /** Operating point minimizing the shortfall to the target (equals the met point when met). */
  closest: OperatingPoint | null;
  targetProbability: number | null; // bootstrap P(target met)
}

export interface DetectionReport {
  sessionsTotal: number;
  sessionsEvaluated: number;
  sessionsSkippedColdStart: number;
  decisionsSkippedColdStart: number;
  refits: number;
  ruleCountAtEnd: number;
  choiceExcluded: number;
  errors: number;
  llmCalls: { rules: number; goal: number; score: number; total: number };
  evaluatedRange: { from: string; to: string } | null;
  overall: Analysis;
  redLine: { forced: number; forcedRealRejects: number };
  excludingRedLine: Analysis;
  learningCurve: Array<{ n: number; positives: number; ap: number; typePriorAp: number; from: string; to: string }>;
  caveats: string[];
}

export interface Item {
  s: number; // evaluated-session index
  y: 0 | 1;
  score: number;
  prior: number;
  redLine: boolean;
  ts: string;
}

// ─── Pure metric helpers ───────────────────────────────────────────────

/** Average precision, ties form a single threshold group (sklearn-style). 0 if no positives. */
export function averagePrecision(items: Array<{ score: number; y: 0 | 1 }>): number {
  let P = 0;
  for (const it of items) P += it.y;
  if (P === 0) return 0;
  const sorted = items.slice().sort((a, b) => b.score - a.score);
  let tp = 0;
  let seen = 0;
  let ap = 0;
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    let gTp = 0;
    while (j < sorted.length && sorted[j]!.score === sorted[i]!.score) {
      gTp += sorted[j]!.y;
      j++;
    }
    seen += j - i;
    tp += gTp;
    if (gTp > 0) ap += (gTp / P) * (tp / seen);
    i = j;
  }
  return ap;
}

const pct = (sorted: number[], q: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))]!;
const interval = (xs: number[]): Interval | null => {
  if (xs.length < 2) return null;
  const s = xs.slice().sort((a, b) => a - b);
  return [pct(s, 0.025), pct(s, 0.975)];
};

export const defaultThresholds = (): number[] => Array.from({ length: 9 }, (_, i) => (i + 1) / 10);

function opOf(r: ThresholdRow): OperatingPoint {
  return { threshold: r.threshold, precision: r.precision, recall: r.recall, flagged: r.flagged };
}

/** Analyze items (paired session bootstrap via shared `draws`: per-session multiplicities). */
export function analyze(items: Item[], S: number, draws: Int32Array[], thresholds: number[], seed: number): Analysis {
  const n = items.length;
  const positives = items.reduce((a, it) => a + it.y, 0);
  const baseRate = n ? positives / n : 0;
  const T = thresholds.length;

  // Per-session sufficient statistics.
  const sPos = new Float64Array(S);
  const sFlag = new Float64Array(S * T);
  const sTp = new Float64Array(S * T);
  const bySession: Item[][] = Array.from({ length: S }, () => []);
  for (const it of items) {
    bySession[it.s]!.push(it);
    sPos[it.s]! += it.y;
    for (let t = 0; t < T; t++) {
      if (it.score >= thresholds[t]!) {
        sFlag[it.s * T + t]!++;
        if (it.y) sTp[it.s * T + t]!++;
      }
    }
  }

  const table: ThresholdRow[] = thresholds.map((threshold, t) => {
    let flagged = 0;
    let tp = 0;
    for (let s = 0; s < S; s++) {
      flagged += sFlag[s * T + t]!;
      tp += sTp[s * T + t]!;
    }
    const precision = flagged ? tp / flagged : 0;
    const recall = positives ? tp / positives : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    return { threshold, flagged, tp, precision, recall, f1, precisionCi: null, recallCi: null };
  });

  const ap = averagePrecision(items);
  const typePriorAp = averagePrecision(items.map((it) => ({ score: it.prior, y: it.y })));

  // Random baseline: seeded random scores, mean AP over repeats.
  const rng = mulberry32(seed ^ 0x9e3779b9);
  let randomAp = 0;
  const reps = n && positives ? 50 : 0;
  for (let r = 0; r < reps; r++) randomAp += averagePrecision(items.map((it) => ({ score: rng(), y: it.y })));
  randomAp = reps ? randomAp / reps : 0;

  // Bootstrap.
  const apDraws: number[] = [];
  const priorDraws: number[] = [];
  const diffDraws: number[] = [];
  const pDraws: number[][] = Array.from({ length: T }, () => []);
  const rDraws: number[][] = Array.from({ length: T }, () => []);
  let metCount = 0;
  let validDraws = 0;
  if (n > 0) {
    for (const c of draws) {
      let P = 0;
      const exp: Item[] = [];
      for (let s = 0; s < S; s++) {
        const m = c[s]!;
        if (!m) continue;
        P += m * sPos[s]!;
        for (let k = 0; k < m; k++) for (const it of bySession[s]!) exp.push(it);
      }
      if (exp.length === 0) continue;
      validDraws++;
      let met = false;
      for (let t = 0; t < T; t++) {
        let f = 0;
        let tp = 0;
        for (let s = 0; s < S; s++) {
          const m = c[s]!;
          if (!m) continue;
          f += m * sFlag[s * T + t]!;
          tp += m * sTp[s * T + t]!;
        }
        const prec = f ? tp / f : undefined;
        const rec = P ? tp / P : undefined;
        if (prec !== undefined) pDraws[t]!.push(prec);
        if (rec !== undefined) rDraws[t]!.push(rec);
        if (prec !== undefined && rec !== undefined && prec >= TARGET_PRECISION && rec >= TARGET_RECALL) met = true;
      }
      if (met) metCount++;
      if (P > 0) {
        const a = averagePrecision(exp);
        const b = averagePrecision(exp.map((it) => ({ score: it.prior, y: it.y })));
        apDraws.push(a);
        priorDraws.push(b);
        diffDraws.push(a - b);
      }
    }
  }
  table.forEach((row, t) => {
    row.precisionCi = interval(pDraws[t]!);
    row.recallCi = interval(rDraws[t]!);
  });

  const eligible = table.filter((r) => r.flagged > 0 && r.precision >= TARGET_PRECISION);
  const best = eligible.reduce<ThresholdRow | null>(
    (b, r) => (!b || r.recall > b.recall || (r.recall === b.recall && r.precision > b.precision) ? r : b),
    null,
  );
  const targetMet = !!best && best.recall >= TARGET_RECALL;
  const shortfall = (r: ThresholdRow): number =>
    Math.max(0, TARGET_RECALL - r.recall) + Math.max(0, TARGET_PRECISION - r.precision);
  const withFlags = table.filter((r) => r.flagged > 0);
  const closestRow = withFlags.reduce<ThresholdRow | null>((b, r) => (!b || shortfall(r) < shortfall(b) ? r : b), null);

  return {
    n,
    positives,
    baseRate,
    ap,
    apCi: interval(apDraws),
    baselines: {
      randomAp,
      randomApAnalytic: baseRate,
      typePriorAp,
      typePriorApCi: interval(priorDraws),
      apMinusTypePriorCi: interval(diffDraws),
      alwaysFlag: { precision: baseRate, recall: n ? 1 : 0 },
    },
    table,
    bestAtPrecision: best ? opOf(best) : null,
    targetMet,
    closest: targetMet && best ? opOf(best) : closestRow ? opOf(closestRow) : null,
    targetProbability: validDraws ? metCount / validDraws : null,
  };
}

// ─── Runner ────────────────────────────────────────────────────────────

export const verdictOf = (d: Decision): "accept" | "reject" | undefined => {
  const o = actualOutcome(d);
  return o.kind === "verdict" ? o.verdict : undefined;
};
export const byTs = (a: Decision, b: Decision): number => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0);

export async function runDetectionBacktest(sessionsIn: DetectionSession[], deps: DetectionDeps): Promise<DetectionReport> {
  const minTrain = deps.minTrainDecisions ?? 20;
  const refitEvery = deps.refitEvery ?? 40;
  const concurrency = Math.max(1, deps.concurrency ?? 6);
  const iters = deps.bootstrapIters ?? 1000;
  const seed = deps.seed ?? 20260101;
  const thresholds = deps.thresholds ?? defaultThresholds();

  const calls = { rules: 0, goal: 0, score: 0 };
  const counting = (k: keyof typeof calls): LlmClient => ({
    complete: (a) => {
      calls[k]++;
      return deps.llm.complete(a);
    },
  });
  const rulesLlm = counting("rules");
  const goalLlm = counting("goal");
  const detector = new ObjectionDetector(counting("score"), { rethrow: true });

  const sessions = sessionsIn
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.startedAt < b.x.startedAt ? -1 : a.x.startedAt > b.x.startedAt ? 1 : a.i - b.i))
    .map((o) => o.x);

  const trainPool: Decision[] = [];
  let rules: Rule[] = [];
  let fitSize = -1;
  let refits = 0;
  let evalSessions = 0;
  let skipped = 0;
  let skippedDecisions = 0;
  let choiceExcluded = 0;
  let errors = 0;
  const items: Item[] = [];

  for (let si = 0; si < sessions.length; si++) {
    const sess = sessions[si]!;
    const ordered = sess.decisions.slice().sort(byTs);
    if (trainPool.length >= minTrain) {
      if (fitSize < 0 || trainPool.length - fitSize >= refitEvery) {
        const snapshot = trainPool.slice();
        rules = await extractRules(snapshot, rulesLlm);
        fitSize = snapshot.length;
        refits++;
      }
      const sIdx = evalSessions++;
      if (sess.firstPrompt && sess.firstPrompt.trim()) calls.goal++;
      const goal = await summarizeGoal(deps.llm, sess.firstPrompt); // counted above (Haiku)

      // Training-pool statistics frozen at session start.
      let poolRej = 0;
      let poolVerdicts = 0;
      const typeCounts = new Map<string, { rej: number; n: number }>();
      for (const p of trainPool) {
        const v = verdictOf(p);
        if (!v) continue;
        poolVerdicts++;
        const c = typeCounts.get(p.type) ?? { rej: 0, n: 0 };
        c.n++;
        if (v === "reject") {
          poolRej++;
          c.rej++;
        }
        typeCounts.set(p.type, c);
      }
      const baseRate = poolVerdicts ? poolRej / poolVerdicts : undefined;
      const rulesNow = rules;
      const poolView = trainPool;

      type Job = { d: Decision; y: 0 | 1; j: number };
      const jobs: Job[] = [];
      ordered.forEach((d, j) => {
        const v = verdictOf(d);
        if (!v) choiceExcluded++;
        else jobs.push({ d, y: v === "reject" ? 1 : 0, j });
      });
      const out: Array<Item | undefined> = new Array(jobs.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < jobs.length) {
          const k = next++;
          const { d, y, j } = jobs[k]!;
          const earlier = ordered.slice(0, j);
          // Only the question: d.chosen / d.signal are never passed.
          const input = {
            type: d.type,
            context: d.context,
            options: d.options,
            ...(d.proposed !== undefined ? { proposed: d.proposed } : {}),
            goal,
            redirections: redirectionsFor(earlier),
            recentActions: sess.context[d.id]?.recentActions ?? [],
            ...(baseRate !== undefined ? { baseRate } : {}),
          };
          const evidence = {
            rules: selectRules(d, rulesNow),
            similarRejects: similarRejects(d, [...poolView, ...earlier]),
          };
          try {
            const sc = await detector.score(input, evidence);
            const tc = typeCounts.get(d.type) ?? { rej: 0, n: 0 };
            out[k] = { s: sIdx, y, score: sc.pObject, prior: (tc.rej + 1) / (tc.n + 2), redLine: sc.redLine !== undefined, ts: d.timestamp };
          } catch {
            errors++;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
      for (const it of out) if (it) items.push(it);
    } else {
      skipped++;
      skippedDecisions += ordered.length;
    }
    for (const d of ordered) if (Number.isFinite(Date.parse(d.timestamp))) trainPool.push(d);
    deps.onProgress?.({ session: si + 1, sessions: sessions.length, scored: items.length });
  }

  // Shared paired bootstrap draws over evaluated sessions.
  const S = evalSessions;
  const rng = mulberry32(seed);
  const draws: Int32Array[] = [];
  if (S > 0) {
    for (let b = 0; b < iters; b++) {
      const c = new Int32Array(S);
      for (let k = 0; k < S; k++) c[Math.floor(rng() * S)]!++;
      draws.push(c);
    }
  }

  const overall = analyze(items, S, draws, thresholds, seed);
  const noRed = items.filter((it) => !it.redLine);
  const excluding = analyze(noRed, S, draws, thresholds, seed + 1);
  const forced = items.filter((it) => it.redLine);

  // Learning curve: 3 equal-count chunks in time order.
  const learningCurve: DetectionReport["learningCurve"] = [];
  if (items.length >= 3) {
    const chrono = items.slice().sort((a, b) => (a.s - b.s));
    const size = Math.ceil(chrono.length / 3);
    for (let c = 0; c < 3; c++) {
      const chunk = chrono.slice(c * size, (c + 1) * size);
      if (!chunk.length) continue;
      const ts = chunk.map((x) => x.ts).sort();
      learningCurve.push({
        n: chunk.length,
        positives: chunk.reduce((a, x) => a + x.y, 0),
        ap: averagePrecision(chunk),
        typePriorAp: averagePrecision(chunk.map((x) => ({ score: x.prior, y: x.y }))),
        from: ts[0]!.slice(0, 10),
        to: ts[ts.length - 1]!.slice(0, 10),
      });
    }
  }

  const allTs = items.map((x) => x.ts).sort();
  const caveats: string[] = [
    "Labels cover only the audited subset; unlabeled decisions keep extractor labels, so rejects hidden among unaudited accepts are invisible and measured recall is a lower bound on true recall.",
    "Single run of a non-deterministic model; repeated runs will differ.",
    "Rules are refit only every refitEvery decisions, so rules lag recent history (refit lag).",
    "Early evaluated sessions have a small training pool (cold start).",
    "Bootstrap resamples sessions; with few sessions or few positives the intervals are unreliable and optimistic.",
  ];
  if (overall.positives < 30) caveats.push(`Small positive count (${overall.positives}); AP and per-threshold recall are noisy.`);
  if (S < 20) caveats.push(`Only ${S} evaluated sessions; session-clustered bootstrap is unstable.`);
  if (errors > 0) caveats.push(`${errors} scoring failures were excluded from all metrics.`);
  if (items.length === 0) caveats.push("No decisions were evaluated.");

  return {
    sessionsTotal: sessions.length,
    sessionsEvaluated: S,
    sessionsSkippedColdStart: skipped,
    decisionsSkippedColdStart: skippedDecisions,
    refits,
    ruleCountAtEnd: rules.length,
    choiceExcluded,
    errors,
    llmCalls: { ...calls, total: calls.rules + calls.goal + calls.score },
    evaluatedRange: allTs.length ? { from: allTs[0]!.slice(0, 10), to: allTs[allTs.length - 1]!.slice(0, 10) } : null,
    overall,
    redLine: { forced: forced.length, forcedRealRejects: forced.filter((x) => x.y === 1).length },
    excludingRedLine: excluding,
    learningCurve,
    caveats,
  };
}

// ─── Formatting (counts and rates only) ────────────────────────────────

export const f2 = (x: number): string => x.toFixed(2);
export const ci = (i: Interval | null): string => (i ? `[${f2(i[0])}, ${f2(i[1])}]` : "n/a");
const op = (o: OperatingPoint | null): string =>
  o ? `threshold ${f2(o.threshold)}: precision ${f2(o.precision)}, recall ${f2(o.recall)} (${o.flagged} flagged)` : "none (no threshold reaches the precision bar)";

export function formatAnalysis(a: Analysis): string[] {
  const L: string[] = [];
  L.push(`  n=${a.n}, positives=${a.positives}, base rate=${f2(a.baseRate)}`);
  L.push(`  PR-AUC (average precision): ${f2(a.ap)}  95% CI ${ci(a.apCi)}`);
  L.push(`  Baselines: random ${f2(a.baselines.randomAp)} (analytic ${f2(a.baselines.randomApAnalytic)}), type prior ${f2(a.baselines.typePriorAp)} CI ${ci(a.baselines.typePriorApCi)}, always-flag precision ${f2(a.baselines.alwaysFlag.precision)} / recall ${f2(a.baselines.alwaysFlag.recall)}`);
  L.push(`  AP minus type-prior AP: ${f2(a.ap - a.baselines.typePriorAp)}  95% CI ${ci(a.baselines.apMinusTypePriorCi)}`);
  L.push("  thresh flagged  prec [95% CI]        recall [95% CI]      F1");
  for (const r of a.table) {
    L.push(
      `  ${f2(r.threshold).padEnd(6)} ${String(r.flagged).padEnd(7)} ${f2(r.precision)} ${ci(r.precisionCi).padEnd(14)} ${f2(r.recall)} ${ci(r.recallCi).padEnd(14)} ${f2(r.f1)}`,
    );
  }
  L.push(`  Best recall at precision >= ${f2(TARGET_PRECISION)}: ${op(a.bestAtPrecision)}`);
  L.push(
    a.targetMet
      ? `  TARGET MET (recall >= ${f2(TARGET_RECALL)} at precision >= ${f2(TARGET_PRECISION)}): ${op(a.closest)}`
      : `  TARGET NOT MET (recall >= ${f2(TARGET_RECALL)} at precision >= ${f2(TARGET_PRECISION)}); closest: ${op(a.closest)}`,
  );
  L.push(`  Bootstrap probability target is met: ${a.targetProbability === null ? "n/a" : f2(a.targetProbability)}`);
  return L;
}

export function formatDetectionReport(r: DetectionReport): string {
  const L: string[] = [];
  L.push("Objection detection backtest (rolling, time-ordered, no leakage)");
  L.push(
    `Sessions: ${r.sessionsTotal} total, ${r.sessionsEvaluated} evaluated, ${r.sessionsSkippedColdStart} cold-start skipped (${r.decisionsSkippedColdStart} decisions)`,
  );
  L.push(`Range: ${r.evaluatedRange ? `${r.evaluatedRange.from} to ${r.evaluatedRange.to}` : "n/a"}; refits ${r.refits}; rules at end ${r.ruleCountAtEnd}`);
  L.push(`Excluded: ${r.choiceExcluded} choice-kind decisions; ${r.errors} scoring errors`);
  L.push(`LLM calls: ${r.llmCalls.total} (rules ${r.llmCalls.rules}, goal ${r.llmCalls.goal}, score ${r.llmCalls.score})`);
  L.push("");
  L.push("Overall");
  L.push(...formatAnalysis(r.overall));
  L.push("");
  L.push(`Red lines: ${r.redLine.forced} decisions forced to pObject 1, of which ${r.redLine.forcedRealRejects} are real rejects`);
  L.push("Excluding red-line decisions (the LLM's own contribution)");
  L.push(...formatAnalysis(r.excludingRedLine));
  L.push("");
  L.push("Learning curve (AP by equal-count chunk, time order)");
  r.learningCurve.forEach((c, i) =>
    L.push(`  chunk ${i + 1} (${c.from}..${c.to}, n=${c.n}, positives=${c.positives}): AP ${f2(c.ap)} vs type prior ${f2(c.typePriorAp)}`),
  );
  if (!r.learningCurve.length) L.push("  not enough decisions");
  L.push("");
  L.push("Caveats");
  for (const c of r.caveats) L.push(`  - ${c}`);
  return L.join("\n");
}
