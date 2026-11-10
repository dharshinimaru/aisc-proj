/** End-to-end: cached PR data → predictions → calibration → report.json + report.md. */
import { join } from "node:path";
import { loadEvents, reviewerHistories } from "./dataset.js";
import { meteredLlm, type BenchLlm } from "./llm.js";
import { PRICES } from "./llm.js";
import { aggregate, gate, writeReport, type Report } from "./report.js";
import { collectPredictions, evaluate, planRun, DEFAULT_CONFIG, type PlanRow, type RunConfig } from "./runner.js";
import type { ReviewEvent } from "./types.js";

export interface BenchOptions {
  dir: string;
  llm: BenchLlm;
  maxCostUsd: number;
  config?: Partial<RunConfig>;
  /** Reviewers need at least this many decisive reviews to be eligible. */
  minReviews?: number;
  /** Eligible reviewers need this many not_approved labels (default 10). */
  minMinority?: number;
  /** Use only the first N unique PRs per repo file (pins a snapshot while collection keeps appending). */
  loadCap?: number;
  /** Marks the report as interim with this explanation. */
  interim?: string;
  log?: (m: string) => void;
  now?: () => Date;
}

export const NOTES = (c: RunConfig, minReviews: number, minMinority: number): string[] => [
  "**Jev is not included**: the spec's other baseline needs Jev API access, which we don't have. Add it as a fourth predictor on the same test points if access arrives.",
  `Label per (reviewer, PR): **not_approved** = CHANGES_REQUESTED, or a COMMENTED review with ≥ 1 substantive comment followed by new author commits before the reviewer approves; **approved** = APPROVED with no later CHANGES_REQUESTED from that reviewer. Approved-then-requested and comment-only PRs are dropped. Bots and self-reviews excluded. PR features are read as the PR stands at collection time (size may have grown after the review). Reviewers' labels come only from the repos in the scan, up to ~1,200 most recent PRs per repo (some repos deeper).`,
  `Split: per reviewer, the last ${c.testSize} labelled reviews are the test window (identical for every predictor and every n); checkpoint n gives each predictor the n reviews immediately before the window. Chronological only; no shuffling. With a ${c.testSize}-review window a reviewer reaches n only if they have ≥ n + ${c.testSize} reviews, so reviewer counts shrink as n grows (shown per row).`,
  `Eligible reviewers: ≥ ${minReviews} labelled reviews and ≥ ${minMinority} not_approved (an always-approve reviewer cannot be calibrated or scored meaningfully). Extended checkpoints: ${c.extended.map((x) => `n=${x.n} only for reviewers with ≥ ${x.minReviews} reviews and ≥ ${x.minMinority} not_approved`).join("; ") || "none"}.`,
  "**The gate was changed from the earlier design.** It is judged at n = 25 and n = 50 (the checkpoints enough reviewers reach); n = 100/200 have too few reviewers to gate on and are informational.",
  "Always-approve (z) predicts P(approve) = 1; it is the accuracy baseline and shows how little accuracy discriminates when most labels are approvals. Its Brier/ECE are deliberately harsh (it is never calibrated).",
  `(c) per-repo base rate: Laplace-smoothed approve rate of the repo over all collected reviewers' reviews strictly before the test window; it does not use the reviewer's history, so it is flat in n.`,
  `(a) and (d) use the same engine prompt and the same model (\`${c.model}\`); each prompt carries at most the ${c.contextCap} most recent past reviews (so (a) gains nothing from n above ${c.contextCap}, while (d) can still use the extra outcomes via calibration and lessons — this favours (d) at n = 200).`,
  "(d) = (a)'s prompt + verified lessons (support ≥ 3, contradictions ≤ ⅓ of support, precision ≥ 0.10 above the reviewer's base rate; mined only from the n past reviews) → raw score → HierarchicalCalibrator. The pooled prior is fit on the *other* reviewers' largest windows (leave-one-reviewer-out; those windows can post-date this reviewer's test period, which we accept because the prior only learns how model confidence maps to outcomes); the user correction is fit on this reviewer's n-window, scored prequentially. At n=0 (d) is the pooled prior alone. (d′) shows engine+state without calibration to separate the two effects.",
  "Per-reviewer ECE uses 10 equal-width bins on a small test window, so it is noisy and biased upward in absolute terms; the gate therefore compares paired differences across reviewers with a bootstrap CI rather than reading absolute ECE. Reviewers' test windows contain few not_approved labels, so many per-reviewer scores are driven by a handful of events.",
  "Cost and latency per decision cover the LLM call at test time (+ calibration, negligible). Calibration warm-up calls over the n-window are billed to total spend but not to per-decision cost. Cached responses report their original tokens/latency; only fresh calls count toward spend.",
  "Budget overshoot is bounded by `concurrency` in-flight calls.",
];

export interface BenchPlan {
  rows: PlanRow[];
  estimatedUsd: number;
}

/** Rough cost: ~350 tokens of fixed prompt + ~85 per past review in context, ~20 output tokens. */
export function estimateCost(rows: PlanRow[], config: RunConfig): number {
  const price = PRICES[config.model];
  if (!price) return NaN;
  const tokensFor = (ctx: number) => 350 + 85 * ctx;
  let usd = 0;
  for (const r of rows) {
    const testCalls = r.reviewers * 2 * config.testSize;
    const ctxTest = Math.min(r.n, config.contextCap);
    let winTokens = 0;
    for (let j = 0; j < r.n; j++) winTokens += tokensFor(Math.min(j, config.contextCap));
    const tokens = testCalls * tokensFor(ctxTest) + r.reviewers * winTokens;
    usd += (tokens * price.in + r.reviewers * (2 * config.testSize + r.n) * 20 * price.out) / 1e6;
  }
  return usd;
}

export function planBench(histories: Map<string, ReviewEvent[]>, config: RunConfig): BenchPlan {
  const { rows } = planRun(histories, config);
  return { rows, estimatedUsd: estimateCost(rows, config) };
}

export async function runGithubBench(opts: BenchOptions): Promise<Report> {
  const config: RunConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const minReviews = opts.minReviews ?? 230;
  const minMinority = opts.minMinority ?? 10;
  const log = opts.log ?? (() => {});
  const events = loadEvents(opts.dir, undefined, opts.loadCap);
  const histories = reviewerHistories(events, minReviews, minMinority);
  const llm = meteredLlm(opts.llm, { maxCostUsd: opts.maxCostUsd, cachePath: join(opts.dir, "llm-cache.jsonl") });

  const plan = planBench(histories, config);
  log(`plan: ${plan.rows.map((r) => `n=${r.n}: ${r.reviewers} reviewers`).join("; ")}; estimated cost ≈ $${plan.estimatedUsd.toFixed(2)} (budget $${opts.maxCostUsd})`);
  const pass1 = await collectPredictions({ histories, allEvents: events, llm, config, log });
  const perReviewer = await evaluate(pass1.reviewers);
  const levels = aggregate(perReviewer, config.levels);
  const extendedLevels = aggregate(perReviewer, config.extended.map((x) => x.n));
  const bar = (r: number, m: number) => reviewerHistories(events, r, m).size;

  const report: Report = {
    ...(opts.interim ? { interim: opts.interim } : {}),
    generatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    config: { ...config, maxCostUsd: opts.maxCostUsd },
    collected: {
      reviewersEligible: histories.size,
      reviewersEvaluated: perReviewer.length,
      reviewsTotal: events.length,
      bars: { a: bar(230, 10), b: bar(100, 10), c: bar(50, 5) },
      loadCap: opts.loadCap ?? null,
    },
    spendUsd: llm.spent,
    llmCalls: { ...llm.calls },
    truncated: pass1.truncated,
    truncatedExtendedOnly: pass1.extendedOnly,
    ...(pass1.truncatedReason ? { truncatedReason: pass1.truncatedReason } : {}),
    levels,
    extendedLevels,
    gate: gate(levels),
    perReviewer,
    notes: NOTES(config, minReviews, minMinority),
  };
  writeReport(opts.dir, report);
  return report;
}

/** Dry run: what would run and what it would roughly cost. No LLM, no API key. */
export function planFromDir(dir: string, minReviews: number, minMinority: number, partial?: Partial<RunConfig>, loadCap?: number): BenchPlan & { reviewers: number } {
  const config: RunConfig = { ...DEFAULT_CONFIG, ...partial };
  const histories = reviewerHistories(loadEvents(dir, undefined, loadCap), minReviews, minMinority);
  return { ...planBench(histories, config), reviewers: histories.size };
}
