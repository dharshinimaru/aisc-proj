/**
 * Backtest: learn rules on decisions older than `splitDays`, predict the most recent
 * `splitDays` of decisions, and score structurally (see verdict.ts / scoring.ts):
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
import { SonnetPredictor } from "./predictor.js";
import { judgeSameIntent } from "./judge.js";
import { scoreDecision, type Scored } from "./scoring.js";
import { actualOutcome } from "./verdict.js";

const DAY_MS = 86_400_000;
const CONCURRENCY = 4;
const MAX_RULES = 8;
const MAX_SIMILAR = 5;
const HIGH_CONF = 0.9;

export interface Rate {
  total: number;
  hits: number;
  rate: number;
  ci95: [number, number];
}

export interface BacktestReport {
  trainCount: number;
  testCount: number;
  ruleCount: number;
  /** (a) accept/reject over verdict-kind decisions. */
  verdict: {
    accuracy: Rate;
    /** Of actual rejects, how many were predicted reject. */
    rejectRecall: Rate;
    /** Of predicted rejects, how many were actual rejects. */
    rejectPrecision: Rate;
    byType: Record<DecisionType, Rate>;
    baselines: { alwaysAccept: number; alwaysReject: number; typePrior: number };
    highConfidence: { threshold: number; accuracy: Rate };
  };
  /** (b) intent match over actual rejects that have an `instead`. */
  intent: {
    /** 'same' among all such rejects. */
    overall: Rate;
    /** 'same' among those where the model also predicted reject. */
    whenPredictedReject: Rate;
    judgeErrors: number;
  };
  /** (c) multiple-choice decisions, exact option label. */
  choice: { accuracy: Rate };
  errors: number;
  trainRange: { from: string; to: string } | null;
  testRange: { from: string; to: string } | null;
  caveats: string[];
}

export interface BacktestDeps {
  llm: LlmClient;
  now?: Date;
  splitDays?: number;
}

const TYPES: DecisionType[] = [
  "library_choice",
  "scope",
  "file_placement",
  "ask_or_proceed",
  "destructive",
  "done_ness",
];

export const rate = (hits: number, total: number): Rate => ({
  total,
  hits,
  rate: total ? hits / total : 0,
  ci95: wilson(hits, total),
});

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

const normKey = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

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

function range(ds: Decision[]): { from: string; to: string } | null {
  if (ds.length === 0) return null;
  const ts = ds.map((d) => d.timestamp).sort();
  return { from: ts[0]!.slice(0, 10), to: ts[ts.length - 1]!.slice(0, 10) };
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

export async function runBacktest(decisions: Decision[], deps: BacktestDeps): Promise<BacktestReport> {
  const now = deps.now ?? new Date();
  const splitDays = deps.splitDays ?? 30;
  const cutoff = now.getTime() - splitDays * DAY_MS;

  const known = decisions.filter((d) => Number.isFinite(Date.parse(d.timestamp)));
  const train = known.filter((d) => Date.parse(d.timestamp) < cutoff);
  const test = known.filter((d) => Date.parse(d.timestamp) >= cutoff && d.chosen && d.signal);

  const rules = await extractRules(train, deps.llm);
  const predictor = new SonnetPredictor(deps.llm, { rethrow: true });
  const judge = (a: string, b: string) => judgeSameIntent(deps.llm, a, b);

  interface Result {
    d: Decision;
    scored?: Scored;
    rawConfidence: number;
  }
  const results: Result[] = new Array(test.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < test.length) {
      const i = next++;
      const d = test[i]!;
      try {
        // Strip chosen/signal: the predictor only ever sees the question.
        const input = { type: d.type, context: d.context, options: d.options, proposed: d.proposed };
        const p = await predictor.predictDetailed(input, buildEvidence(d, rules, train));
        results[i] = { d, scored: await scoreDecision(d, p, judge), rawConfidence: p.rawConfidence };
      } catch {
        results[i] = { d, rawConfidence: 0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, test.length) }, worker));

  const errors = results.filter((r) => !r.scored).length;
  const vr = results.flatMap((r) => (r.scored?.kind === "verdict" ? [{ ...r, s: r.scored }] : []));
  const cr = results.flatMap((r) => (r.scored?.kind === "choice" ? [r.scored] : []));

  const verdictOk = (r: { s: Extract<Scored, { kind: "verdict" }> }): boolean => r.s.verdictCorrect;
  const actualRejects = vr.filter((r) => r.s.actual === "reject");
  const predictedRejects = vr.filter((r) => r.s.predicted === "reject");

  const byType = {} as Record<DecisionType, Rate>;
  for (const t of TYPES) {
    const rs = vr.filter((r) => r.d.type === t);
    byType[t] = rate(rs.filter(verdictOk).length, rs.length);
  }

  const priors = typePriors(train);
  const vtotal = vr.length;
  const baselines = {
    alwaysAccept: vtotal ? vr.filter((r) => r.s.actual === "accept").length / vtotal : 0,
    alwaysReject: vtotal ? actualRejects.length / vtotal : 0,
    typePrior: vtotal
      ? vr.filter((r) => (priors.get(r.d.type) ?? "accept") === r.s.actual).length / vtotal
      : 0,
  };

  const hi = vr.filter((r) => r.rawConfidence >= HIGH_CONF);
  const withIntent = vr.filter((r) => r.s.intent !== undefined);
  const withIntentPredReject = withIntent.filter((r) => r.s.predicted === "reject");
  const same = (rs: typeof vr): number => rs.filter((r) => r.s.intent === "same").length;

  const accuracy = rate(vr.filter(verdictOk).length, vtotal);
  const report: BacktestReport = {
    trainCount: train.length,
    testCount: test.length,
    ruleCount: rules.length,
    verdict: {
      accuracy,
      rejectRecall: rate(actualRejects.filter((r) => r.s.predicted === "reject").length, actualRejects.length),
      rejectPrecision: rate(predictedRejects.filter((r) => r.s.actual === "reject").length, predictedRejects.length),
      byType,
      baselines,
      highConfidence: {
        threshold: HIGH_CONF,
        accuracy: rate(hi.filter(verdictOk).length, hi.length),
      },
    },
    intent: {
      overall: rate(same(withIntent), withIntent.length),
      whenPredictedReject: rate(same(withIntentPredReject), withIntentPredReject.length),
      judgeErrors: withIntent.filter((r) => r.s.intent === "error").length,
    },
    choice: { accuracy: rate(cr.filter((c) => c.correct).length, cr.length) },
    errors,
    trainRange: range(train),
    testRange: range(test),
    caveats: [],
  };

  const caveats = report.caveats;
  const small = (name: string, r: Rate): void => {
    if (r.total > 0 && r.total < 30) {
      const half = Math.round(((r.ci95[1] - r.ci95[0]) / 2) * 100);
      caveats.push(`${name}: small sample (n=${r.total}), about +/-${half} pp at 95% confidence (Wilson interval).`);
    }
  };
  small("Accept/reject accuracy", accuracy);
  small("Reject recall", report.verdict.rejectRecall);
  small("Reject precision", report.verdict.rejectPrecision);
  small("Intent match (all rejects)", report.intent.overall);
  small("Intent match (predicted reject)", report.intent.whenPredictedReject);
  small("Multiple-choice accuracy", report.choice.accuracy);
  const trainSpanDays = train.length
    ? (Math.max(...train.map((d) => Date.parse(d.timestamp))) -
        Math.min(...train.map((d) => Date.parse(d.timestamp)))) /
      DAY_MS
    : 0;
  if (trainSpanDays < 30) {
    caveats.push(`Training history spans only ${Math.round(trainSpanDays)} days (< 30); rules may be thin.`);
  }
  if (train.length < 20) {
    caveats.push(`Only ${train.length} training decisions (< 20); few rules can be learned.`);
  }
  if (errors > 0) caveats.push(`${errors} prediction(s) failed and were excluded from every metric.`);
  if (report.intent.judgeErrors > 0) {
    caveats.push(`${report.intent.judgeErrors} intent judgment(s) failed and were counted as not matching.`);
  }
  caveats.push("Rejects are the rare class: compare accuracy with always-accept and read recall/precision.");
  caveats.push("Intent match is judged by a model (Haiku) and is approximate.");
  return report;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const fmt = (r: Rate): string =>
  r.total ? `${r.hits}/${r.total} = ${pct(r.rate)} (95% CI ${pct(r.ci95[0])} to ${pct(r.ci95[1])})` : "n/a (no cases)";

export function formatReport(r: BacktestReport): string {
  const L: string[] = [];
  L.push("Backtest: learn on older history, predict the last 30 days");
  L.push(`  Train: ${r.trainCount} decisions${r.trainRange ? ` (${r.trainRange.from} to ${r.trainRange.to})` : ""}, ${r.ruleCount} rules`);
  L.push(`  Test:  ${r.testCount} decisions${r.testRange ? ` (${r.testRange.from} to ${r.testRange.to})` : ""}`);
  L.push("");
  L.push("Accept vs reject of the agent's proposed action:");
  L.push(`  Accuracy:         ${fmt(r.verdict.accuracy)}`);
  L.push(`  Reject recall:    ${fmt(r.verdict.rejectRecall)}`);
  L.push(`  Reject precision: ${fmt(r.verdict.rejectPrecision)}`);
  if (r.verdict.highConfidence.accuracy.total > 0) {
    L.push(`  At raw confidence >= ${r.verdict.highConfidence.threshold}: ${fmt(r.verdict.highConfidence.accuracy)}`);
  }
  L.push("  Baselines (same test set):");
  L.push(`    personify       ${pct(r.verdict.accuracy.rate)}`);
  L.push(`    always accept   ${pct(r.verdict.baselines.alwaysAccept)}`);
  L.push(`    always reject   ${pct(r.verdict.baselines.alwaysReject)}`);
  L.push(`    type prior      ${pct(r.verdict.baselines.typePrior)}`);
  L.push("  By decision type (accuracy):");
  for (const [t, b] of Object.entries(r.verdict.byType)) {
    if (b.total) L.push(`    ${t.padEnd(16)} ${String(b.hits).padStart(4)}/${String(b.total).padEnd(4)} ${pct(b.rate)}`);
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
