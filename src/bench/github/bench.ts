/** End-to-end: cached PR data → predictions → calibration → report.json + report.md. */
import { join } from "node:path";
import { loadEvents, reviewerHistories } from "./dataset.js";
import { EST_CHARS_PER_TOKEN, PRICES, meteredLlm, type BenchLlm } from "./llm.js";
import { createHash } from "node:crypto";
import { aggregate, gateCalibratedBeatsRaw, gatePersonalBeatsPooled, panels, PERSONAL_LEVELS, PERSONAL_MIN_REVIEWERS, writeReport, type Report } from "./report.js";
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
  /** Switch to extended-first ordering when the cache-aware estimate exceeds the budget (default true). */
  autoExtendedFirst?: boolean;
  log?: (m: string) => void;
  now?: () => Date;
}

export const NOTES = (c: RunConfig, minReviews: number, minMinority: number): string[] => [
  "**Jev is not included**: the spec's other baseline needs Jev API access, which we don't have. Add it as another predictor on the same test points if access arrives.",
  `Label per (reviewer, PR): **not_approved** = CHANGES_REQUESTED, or a COMMENTED review with ≥ 1 substantive comment followed by new author commits before the reviewer approves; **approved** = APPROVED with no later CHANGES_REQUESTED from that reviewer. Approved-then-requested and comment-only PRs are dropped. Bots and self-reviews excluded. PR features are read as the PR stands at collection time (size may have grown after the review). Labels come only from the repos in the scan.`,
  `Split: per reviewer, the last ${c.testSize} labelled reviews are the test window (identical for every predictor and every n); checkpoint n gives each predictor the n reviews immediately before the window. Chronological only; no shuffling. A reviewer reaches n only with ≥ n + ${c.testSize} reviews, so reviewer counts shrink as n grows (shown per row).`,
  `Eligible reviewers: ≥ ${minReviews} labelled reviews and ≥ ${minMinority} not_approved. Extended checkpoints: ${c.extended.map((x) => `n=${x.n} for reviewers with ≥ ${x.minReviews} reviews and ≥ ${x.minMinority} not_approved`).join("; ") || "none"}.`,
  "**Predictors.** (z) always-approve, P = 1. (c) Laplace-smoothed per-repo approve rate over all collected reviewers' reviews before the test window; flat in n. (e) the reviewer's own Laplace-smoothed approve rate over the same n past reviews (0.5 at n = 0). (a) the frontier LLM with the n past reviews in context. (f) (a)'s exact scores passed through the *pooled* calibration prior only: no per-user correction, no lessons, never sees this reviewer's outcomes. (d) Personify: (a)'s prompt plus verified lessons → raw score → pooled prior + per-user correction fit on the n-window. (d′) is (d) before calibration.",
  "(g) Hierarchical logistic: logit(p) = a·logit(p_LLM) + b + u_reviewer, with a, b and the variance of u fit across the *other* reviewers' pooled windows and u_reviewer fit on this reviewer's own n past outcomes only (Gaussian prior, partially pooled). It reuses the cached (a) scores: no extra LLM calls. P(LLM) is clipped to [0.01, 0.99] before the logit. (g) was added after (d)'s result was known, so its verdict is exploratory.",
  "**What (d) − (f) isolates**: everything personal, i.e. the verified lessons in the prompt plus the per-user calibration correction. (f) − (a) isolates the pooled calibration. (d) − (a) is the sum.",
  `(a), (d) and (f) use the same model (\`${c.model}\`); each prompt carries at most the ${c.contextCap} most recent past reviews, so at n above ${c.contextCap} (a)/(f) cannot use extra history while (d) can use the extra outcomes via calibration and lessons.`,
  "Lessons: support ≥ 3, contradictions ≤ ⅓ of support, precision ≥ 0.10 above the reviewer's base rate, mined only from the n past reviews.",
  "Pooled prior: each *other* reviewer contributes their largest window among the primary levels (leave-one-reviewer-out), so primary results do not depend on whether extended levels were run. Those windows can post-date this reviewer's test period; accepted because the prior only learns how model confidence maps to outcomes. (f)'s prior is fit on plain (a)-style scores, (d)'s on engine+state scores, so each is calibrated on its own kind of raw score. At n = 0, (d) and (f) are the pooled prior alone.",
  "**Brier is the primary metric** (a proper scoring rule). Per-reviewer ECE uses 10 equal-width bins on a small test window, is noisy and biased upward, and a constant predictor can score low on it, so it is secondary and not gated. Test windows hold few not_approved labels, so individual reviewer scores are driven by a handful of events; the gates compare paired differences across reviewers with bootstrap CIs.",
  "Balanced panels hold the same reviewers at every level, so the widening test is not an artefact of which reviewers reach which n.",
  "Cost and latency per decision cover the LLM call at test time (+ calibration, negligible). Window warm-up calls are billed to total spend, not to per-decision cost. Cached responses report their original tokens/latency; only fresh calls count toward spend.",
  "Budget overshoot is bounded by `concurrency` in-flight calls. With `extendedFirst` (set automatically when the estimate exceeds the budget) the bar-(a) reviewers run through every level before the primary-only reviewers, so a budget cut trims primary-only reviewers and never the n=100/200 panel.",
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
    // (a)-style window calls (for (f)) add roughly half again wherever a lesson was already verified; the rest hit the cache.
    const tokens = testCalls * tokensFor(ctxTest) + r.reviewers * winTokens * 1.5;
    usd += (tokens * price.in + r.reviewers * (2 * config.testSize + 1.5 * r.n) * 20 * price.out) / 1e6;
  }
  return usd;
}

export function planBench(histories: Map<string, ReviewEvent[]>, config: RunConfig): BenchPlan {
  const { rows } = planRun(histories, config);
  return { rows, estimatedUsd: estimateCost(rows, config) };
}

export interface FreshEstimate {
  freshCalls: number;
  cachedCalls: number;
  estimatedUsd: number;
}

/**
 * Cache-aware cost estimate: replays the real run's prompt construction against the real response cache without
 * calling the API, and prices only the calls that would miss it (tokens ≈ chars / EST_CHARS_PER_TOKEN, 20 output tokens).
 * Prompts depend only on history and labels, never on model output, so this matches the real run's calls.
 */
export async function estimateFreshCost(args: {
  histories: Map<string, ReviewEvent[]>;
  allEvents: ReviewEvent[];
  config: RunConfig;
  cachePath: string;
}): Promise<FreshEstimate> {
  const estimator: BenchLlm = {
    async complete(req) {
      return { text: '{"p_approve": 0.5}', inputTokens: Math.ceil((req.system.length + req.user.length) / EST_CHARS_PER_TOKEN), outputTokens: 20, latencyMs: 0 };
    },
  };
  const llm = meteredLlm(estimator, { maxCostUsd: Number.POSITIVE_INFINITY, cachePath: args.cachePath, persist: false });
  await collectPredictions({ histories: args.histories, allEvents: args.allEvents, llm, config: args.config });
  return { freshCalls: llm.calls.fresh, cachedCalls: llm.calls.cached, estimatedUsd: llm.spent };
}

export async function runGithubBench(opts: BenchOptions): Promise<Report> {
  let config: RunConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const minReviews = opts.minReviews ?? 230;
  const minMinority = opts.minMinority ?? 10;
  const log = opts.log ?? (() => {});
  const events = loadEvents(opts.dir, undefined, opts.loadCap);
  const histories = reviewerHistories(events, minReviews, minMinority);
  const llm = meteredLlm(opts.llm, { maxCostUsd: opts.maxCostUsd, cachePath: join(opts.dir, "llm-cache.jsonl") });

  const plan = planBench(histories, config);
  const fresh = await estimateFreshCost({ histories, allEvents: events, config, cachePath: join(opts.dir, "llm-cache.jsonl") });
  log(`plan: ${plan.rows.map((r) => `n=${r.n}: ${r.reviewers} reviewers`).join("; ")}; cache-aware estimate ≈ $${fresh.estimatedUsd.toFixed(2)} for ${fresh.freshCalls} fresh calls (${fresh.cachedCalls} cached) (budget $${opts.maxCostUsd})`);
  if ((opts.autoExtendedFirst ?? true) && !config.extendedFirst && fresh.estimatedUsd > opts.maxCostUsd) {
    // The plan won't fit: protect the n=100/200 panel (it answers "personal beats pooled") and trim primary-only reviewers instead.
    config = { ...config, extendedFirst: true };
    log(`estimated cost $${fresh.estimatedUsd.toFixed(2)} exceeds the $${opts.maxCostUsd} budget: running extended-eligible reviewers first so any cut falls on primary-only reviewers`);
  }
  const pass1 = await collectPredictions({ histories, allEvents: events, llm, config, log });
  const perReviewer = await evaluate(pass1.reviewers, undefined, config.levels);
  const levels = aggregate(perReviewer, config.levels);
  const extendedLevels = aggregate(perReviewer, config.extended.map((x) => x.n));
  const chain: number[] = [];
  const chains: number[][] = [];
  for (const n of [...config.levels, ...config.extended.map((x) => x.n)].filter((n) => n >= 10).sort((a, b) => a - b)) {
    if (!chain.includes(n)) chain.push(n);
    if (chain.length >= 3) chains.push([...chain]);
  }
  const allLevels = [...levels, ...extendedLevels];
  const pans = panels(perReviewer, chains);
  const prs = new Set(events.map((e) => `${e.pr.repo}#${e.pr.number}`));
  const snapshot = createHash("sha256").update([...prs].sort().join("\n")).digest("hex").slice(0, 10);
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
      snapshot,
    },
    spendUsd: llm.spent,
    llmCalls: { ...llm.calls },
    truncated: pass1.truncated,
    truncatedExtendedOnly: pass1.extendedOnly,
    truncatedPrimaryTail: pass1.primaryTail,
    ...(pass1.truncatedReason ? { truncatedReason: pass1.truncatedReason } : {}),
    levels,
    extendedLevels,
    panels: pans,
    gate: gateCalibratedBeatsRaw(levels),
    gatePersonal: gatePersonalBeatsPooled(allLevels, pans),
    gatePersonalG: gatePersonalBeatsPooled(allLevels, pans, { levels: PERSONAL_LEVELS, minReviewers: PERSONAL_MIN_REVIEWERS, pair: "g-f" }),
    gateIntercept: gatePersonalBeatsPooled(allLevels, pans, { levels: PERSONAL_LEVELS, minReviewers: PERSONAL_MIN_REVIEWERS, pair: "g-g0" }),
    perReviewer,
    notes: NOTES(config, minReviews, minMinority),
  };
  writeReport(opts.dir, report);
  return report;
}

/** Dry run: what would run, and what it would cost given the response cache. No LLM, no API key. */
export async function planFromDir(
  dir: string,
  minReviews: number,
  minMinority: number,
  partial?: Partial<RunConfig>,
  loadCap?: number,
): Promise<BenchPlan & { reviewers: number; fresh: FreshEstimate }> {
  const config: RunConfig = { ...DEFAULT_CONFIG, ...partial };
  const events = loadEvents(dir, undefined, loadCap);
  const histories = reviewerHistories(events, minReviews, minMinority);
  const fresh = await estimateFreshCost({ histories, allEvents: events, config, cachePath: join(dir, "llm-cache.jsonl") });
  return { ...planBench(histories, config), reviewers: histories.size, fresh };
}
