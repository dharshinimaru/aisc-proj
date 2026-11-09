/** End-to-end: cached PR data → predictions → calibration → report.json + report.md. */
import { join } from "node:path";
import { loadEvents, reviewerHistories } from "./dataset.js";
import { meteredLlm, type BenchLlm } from "./llm.js";
import { aggregate, gate, writeReport, type Report } from "./report.js";
import { collectPredictions, evaluate, DEFAULT_CONFIG, type RunConfig } from "./runner.js";

export interface BenchOptions {
  dir: string;
  llm: BenchLlm;
  maxCostUsd: number;
  config?: Partial<RunConfig>;
  /** Reviewers need at least this many decisive reviews to be eligible. */
  minReviews?: number;
  /** Eligible reviewers need this many not_approved labels (default 10). */
  minMinority?: number;
  log?: (m: string) => void;
  now?: () => Date;
}

export const NOTES = (c: RunConfig, minReviews: number, minMinority: number): string[] => [
  "**Jev is not included**: the spec's other baseline needs Jev API access, which we don't have. Add it as a fourth predictor on the same test points if access arrives.",
  `Label per (reviewer, PR): **not_approved** = CHANGES_REQUESTED, or a COMMENTED review with ≥ 1 substantive comment followed by new author commits before the reviewer approves; **approved** = APPROVED with no later CHANGES_REQUESTED from that reviewer. Approved-then-requested and comment-only PRs are dropped. Bots and self-reviews excluded. PR features are read as the PR stands at collection time (size may have grown after the review).`,
  `Split: per reviewer, the last ${c.testSize} reviews are the test window (identical for every predictor and every n); a learning-curve point n gives each predictor the n reviews immediately before the window. Chronological only; no shuffling.`,
  `(c) per-repo base rate: Laplace-smoothed approve rate of the repo over all collected reviewers' reviews strictly before the test window; it does not use the reviewer's history, so it is flat in n.`,
  `(a) and (d) use the same engine prompt and model (\`${c.model}\`); each prompt carries at most the ${c.contextCap} most recent past reviews. **At n above ${c.contextCap}, (a) cannot use the extra history while (d) can use it via calibration and lessons, which favours (d); raise --context-cap to test (a) at full strength.**`,
  "(d) = (a)'s prompt + verified lessons (support ≥ 3, contradictions ≤ ⅓ of support, precision ≥ 0.10 above the reviewer's base rate; mined only from the n past reviews) → raw score → HierarchicalCalibrator. The pooled prior is fit on the *other* reviewers' windows (leave-one-reviewer-out); the user correction on this reviewer's n-window, scored prequentially. At n=0 (d) is the pooled prior alone. (d′) shows the engine+state without calibration to separate the two effects.",
  "Per-reviewer ECE uses 10 equal-width bins on a small test window, so it is noisy and biased upward in absolute terms; the gate therefore compares paired differences across reviewers with a bootstrap CI rather than reading absolute ECE.",
  "Cost and latency per decision cover the LLM call at test time (+ calibration, negligible). Calibration warm-up calls over the n-window are billed to total spend but not to per-decision cost. Cached responses report their original tokens/latency; only fresh calls count toward spend.",
  `Reviewers must have ≥ ${minReviews} decisive reviews and ≥ ${minMinority} not_approved labels (an always-approve reviewer cannot be calibrated or scored meaningfully); those with fewer than n + ${c.testSize} reviews simply don't appear at level n (reviewer counts are shown per level).`,
  "Budget overshoot is bounded by `concurrency` in-flight calls.",
];

export async function runGithubBench(opts: BenchOptions): Promise<Report> {
  const config: RunConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const minReviews = opts.minReviews ?? 230;
  const minMinority = opts.minMinority ?? 10;
  const log = opts.log ?? (() => {});
  const events = loadEvents(opts.dir);
  const histories = reviewerHistories(events, minReviews, minMinority);
  const llm = meteredLlm(opts.llm, { maxCostUsd: opts.maxCostUsd, cachePath: join(opts.dir, "llm-cache.jsonl") });

  const pass1 = await collectPredictions({ histories, allEvents: events, llm, config, log });
  const perReviewer = await evaluate(pass1.reviewers);
  const levels = aggregate(perReviewer, config.levels);

  const report: Report = {
    generatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    config: { ...config, maxCostUsd: opts.maxCostUsd },
    collected: { reviewersEligible: histories.size, reviewersEvaluated: perReviewer.length, reviewsTotal: events.length },
    spendUsd: llm.spent,
    llmCalls: { ...llm.calls },
    truncated: pass1.truncated,
    ...(pass1.truncatedReason ? { truncatedReason: pass1.truncatedReason } : {}),
    levels,
    gate: gate(levels),
    perReviewer,
    notes: NOTES(config, minReviews, minMinority),
  };
  writeReport(opts.dir, report);
  return report;
}
