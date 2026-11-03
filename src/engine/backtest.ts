/**
 * Backtest: learn rules on decisions older than `splitDays`, predict the most recent
 * `splitDays` of decisions, and score against what the user actually chose.
 *
 * Pure and injectable (LlmClient is passed in). Privacy: the report holds counts and
 * aggregates only; no decision text is ever included in it.
 */
import type { Decision, DecisionType, Rule } from "../shared/schema.js";
import type { Evidence } from "../shared/contracts.js";
import type { LlmClient } from "./llm.js";
import { extractRules } from "./rules.js";
import { SonnetPredictor, choicesMatch } from "./predictor.js";

const DAY_MS = 86_400_000;
const CONCURRENCY = 4;
const MAX_RULES = 8;
const MAX_SIMILAR = 5;
const HIGH_CONF = 0.9;

export interface Bucket {
  total: number;
  correct: number;
  accuracy: number;
}

export interface BacktestReport {
  trainCount: number;
  testCount: number;
  ruleCount: number;
  total: number;
  correct: number;
  accuracy: number;
  accuracyCI95: [number, number];
  byType: Record<DecisionType, Bucket>;
  bySignal: Record<string, Bucket>;
  baselines: {
    /** Always predict "reject" (matches any chosen that starts with a negation). */
    alwaysReject: number;
    /** Always predict the agent's proposed action (or "accept" when none). */
    alwaysAccept: number;
    /** Per decision type, predict the most frequent `chosen` seen in train. */
    typePrior: number;
  };
  highConfidence: { threshold: number; count: number; accuracy: number };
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

const bucket = (total: number, correct: number): Bucket => ({
  total,
  correct,
  accuracy: total ? correct / total : 0,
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

function typePriors(train: Decision[]): Map<DecisionType, string> {
  const counts = new Map<DecisionType, Map<string, { n: number; raw: string }>>();
  for (const d of train) {
    if (!d.chosen) continue;
    const m = counts.get(d.type) ?? new Map();
    const k = normKey(d.chosen);
    const e = m.get(k) ?? { n: 0, raw: d.chosen };
    e.n++;
    m.set(k, e);
    counts.set(d.type, m);
  }
  const out = new Map<DecisionType, string>();
  for (const [type, m] of counts) {
    let best: { n: number; raw: string } | undefined;
    for (const e of m.values()) if (!best || e.n > best.n) best = e;
    if (best) out.set(type, best.raw);
  }
  return out;
}

export async function runBacktest(decisions: Decision[], deps: BacktestDeps): Promise<BacktestReport> {
  const now = deps.now ?? new Date();
  const splitDays = deps.splitDays ?? 30;
  const cutoff = now.getTime() - splitDays * DAY_MS;

  const known = decisions.filter((d) => Number.isFinite(Date.parse(d.timestamp)));
  const train = known.filter((d) => Date.parse(d.timestamp) < cutoff);
  const test = known.filter((d) => Date.parse(d.timestamp) >= cutoff && d.chosen);

  const rules = await extractRules(train, deps.llm);
  const predictor = new SonnetPredictor(deps.llm, { rethrow: true });

  interface Result {
    d: Decision;
    correct: boolean;
    rawConfidence: number;
    error: boolean;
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
        const p = await predictor.predict(input, buildEvidence(d, rules, train));
        results[i] = {
          d,
          correct: choicesMatch(p.choice, d.chosen!),
          rawConfidence: p.rawConfidence,
          error: false,
        };
      } catch {
        results[i] = { d, correct: false, rawConfidence: 0, error: true };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, test.length) }, worker));

  const total = results.length;
  const correct = results.filter((r) => r.correct).length;
  const errors = results.filter((r) => r.error).length;

  const typeAcc = {} as Record<DecisionType, Bucket>;
  for (const t of TYPES) {
    const rs = results.filter((r) => r.d.type === t);
    typeAcc[t] = bucket(rs.length, rs.filter((r) => r.correct).length);
  }
  const bySignal: Record<string, Bucket> = {};
  for (const sig of new Set(results.map((r) => r.d.signal ?? "unknown"))) {
    const rs = results.filter((r) => (r.d.signal ?? "unknown") === sig);
    bySignal[sig] = bucket(rs.length, rs.filter((r) => r.correct).length);
  }

  const priors = typePriors(train);
  const frac = (n: number): number => (total ? n / total : 0);
  const baselines = {
    alwaysReject: frac(results.filter((r) => choicesMatch("reject", r.d.chosen!)).length),
    alwaysAccept: frac(results.filter((r) => choicesMatch(r.d.proposed ?? "accept", r.d.chosen!)).length),
    typePrior: frac(
      results.filter((r) => {
        const p = priors.get(r.d.type);
        return p !== undefined && choicesMatch(p, r.d.chosen!);
      }).length,
    ),
  };

  const hi = results.filter((r) => r.rawConfidence >= HIGH_CONF);
  const highConfidence = {
    threshold: HIGH_CONF,
    count: hi.length,
    accuracy: hi.length ? hi.filter((r) => r.correct).length / hi.length : 0,
  };

  const ci = wilson(correct, total);
  const caveats: string[] = [];
  if (total < 30) {
    const half = Math.round(((ci[1] - ci[0]) / 2) * 100);
    caveats.push(`Small sample (${total} test decisions): about ±${half} pp at 95% confidence (Wilson interval).`);
  }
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
  if (errors > 0) caveats.push(`${errors} prediction(s) failed and were counted as incorrect.`);
  caveats.push(
    "Corrections are stored as free text; a predicted reject matches any negation-start sentence, so compare against the baselines.",
  );

  return {
    trainCount: train.length,
    testCount: test.length,
    ruleCount: rules.length,
    total,
    correct,
    accuracy: total ? correct / total : 0,
    accuracyCI95: ci,
    byType: typeAcc,
    bySignal,
    baselines,
    highConfidence,
    errors,
    trainRange: range(train),
    testRange: range(test),
    caveats,
  };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

export function formatReport(r: BacktestReport): string {
  const L: string[] = [];
  L.push("Backtest: learn on older history, predict the last 30 days");
  L.push(`  Train: ${r.trainCount} decisions${r.trainRange ? ` (${r.trainRange.from} to ${r.trainRange.to})` : ""}, ${r.ruleCount} rules`);
  L.push(`  Test:  ${r.testCount} decisions${r.testRange ? ` (${r.testRange.from} to ${r.testRange.to})` : ""}`);
  L.push("");
  L.push(
    `Predicted correctly: ${r.correct}/${r.total} = ${pct(r.accuracy)} (95% CI ${pct(r.accuracyCI95[0])} to ${pct(r.accuracyCI95[1])})`,
  );
  if (r.highConfidence.count > 0) {
    L.push(
      `  At raw confidence >= ${r.highConfidence.threshold}: ${r.highConfidence.count} predictions, ${pct(r.highConfidence.accuracy)} correct`,
    );
  }
  L.push("");
  L.push("By decision type:");
  for (const [t, b] of Object.entries(r.byType)) {
    if (b.total) L.push(`  ${t.padEnd(16)} ${String(b.correct).padStart(4)}/${String(b.total).padEnd(4)} ${pct(b.accuracy)}`);
  }
  L.push("");
  L.push("By signal:");
  for (const [s, b] of Object.entries(r.bySignal)) {
    L.push(`  ${s.padEnd(16)} ${String(b.correct).padStart(4)}/${String(b.total).padEnd(4)} ${pct(b.accuracy)}`);
  }
  L.push("");
  L.push("Baselines (same test set):");
  L.push(`  personify          ${pct(r.accuracy)}`);
  L.push(`  always reject      ${pct(r.baselines.alwaysReject)}`);
  L.push(`  always accept      ${pct(r.baselines.alwaysAccept)}`);
  L.push(`  type prior         ${pct(r.baselines.typePrior)}`);
  if (r.caveats.length) {
    L.push("");
    L.push("Caveats:");
    for (const c of r.caveats) L.push(`  - ${c}`);
  }
  return L.join("\n");
}
