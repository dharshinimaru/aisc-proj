/**
 * Benchmark runner. Chronological splits only, per reviewer:
 *
 *   |<------------ history (first L−T reviews) ------------>|<-- test window (last T reviews) -->|
 *                                   |<--- last n past outcomes --->|
 *
 * A learning-curve point n ∈ {0,10,50,200} gives every predictor exactly the last n history
 * outcomes before the test window, and nothing else about the reviewer. Test points are the same
 * for every predictor and every n. Nothing from the test window is used to fit anything.
 *
 * Pass 1 (LLM calls): raw scores for test points under (a) and (d), plus *prequential* raw scores
 *   over each n-window (item j predicted from items 0..j−1 of the window) to train calibration.
 * Pass 2 (no LLM): for each reviewer, a fresh HierarchicalCalibrator is given the pooled outcomes
 *   of every *other* reviewer (leave-one-reviewer-out prior), refit, then this reviewer's n-window
 *   outcomes, then calibrates their test scores. So (d) at n=0 is "pooled prior only".
 */
import { HierarchicalCalibrator, accuracy, brier, ece, fitHierLogistic, logit, predictLogistic, reviewerIntercept, type LogisticGroup } from "../../core/calibration/index.js";
import type { CalibrationKey } from "../../shared/decision.js";
import { BudgetExceededError, type MeteredLlm } from "./llm.js";
import { BENCH_DOMAIN } from "./lessons.js";
import { predictFrontier, predictPersonifyRaw, RepoBaseRate, type LlmPredictorOptions, type Prediction } from "./predictors.js";
import { mapPool, shuffled } from "./stats.js";
import type { ReviewEvent } from "./types.js";

/** A learning-curve level run only for reviewers meeting a stricter bar, reported separately. */
export interface ExtendedLevel {
  n: number;
  minReviews: number;
  minMinority: number;
}

export interface RunConfig {
  /** Checkpoints run for every eligible reviewer (those with enough history). */
  levels: number[];
  /** Extra checkpoints for the bar-(a)/(b) subsets; run after all primary levels so a budget cut can't damage the main table. */
  extended: ExtendedLevel[];
  testSize: number;
  /**
   * Run the extended-eligible (bar-(a)) reviewers through every level, extended included, *before* the
   * remaining primary-only reviewers, so a budget cut trims primary reviewers and never the n=100/200 panel.
   */
  extendedFirst: boolean;
  contextCap: number;
  model: string;
  maxReviewers?: number;
  concurrency: number;
  seed: number;
}

export const DEFAULT_CONFIG: RunConfig = {
  levels: [0, 10, 25, 50],
  // Both extended levels use the same bar-(a) reviewers, so they form one balanced panel for the widening test.
  extended: [
    { n: 100, minReviews: 230, minMinority: 10 },
    { n: 200, minReviews: 230, minMinority: 10 },
  ],
  testSize: 25,
  extendedFirst: false,
  contextCap: 100,
  model: "claude-haiku-5-5",
  concurrency: 8,
  seed: 1,
};

/** Output of pass 1 for one reviewer. */
export interface ReviewerRaw {
  reviewer: string;
  historyLen: number;
  y: (0 | 1)[]; // test labels, 1 = approved
  repos: string[];
  baseRate: Prediction[]; // (c)
  levels: Record<
    number,
    {
      a: Prediction[];
      d: Prediction[]; // raw engine+state score, uncalibrated
      /**
       * Prequential raw scores over the n-window: p = (d)'s engine+state prompt, pa = (a)'s plain prompt
       * (identical, and served from cache, whenever no lesson was verified yet), y = 1 if approved.
       */
      window: { p: number; pa: number; y: 0 | 1 }[];
    }
  >;
}

export interface Metrics {
  n: number;
  accuracy: number;
  brier: number;
  ece: number;
  costPerDecision: number;
  latencyMs: number;
  parseFailures: number;
}

export interface ReviewerResult {
  reviewer: string;
  testSize: number;
  testApprovalRate: number;
  /** keyed by n */
  levels: Record<number, { z: Metrics; c: Metrics; e: Metrics; a: Metrics; f: Metrics; g: Metrics; g0: Metrics; d0: Metrics; d: Metrics }>;
}

/** The always-approve baseline: P(approve) = 1 on every test point, no model, no cost. */
const ALWAYS_APPROVE: Prediction = { p: 1, costUsd: 0, latencyMs: 0, parsed: true };

const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

export function metricsFor(preds: Prediction[], y: number[], extraLatencyMs = 0): Metrics {
  const ps = preds.map((p) => p.p);
  return {
    n: preds.length,
    accuracy: accuracy(ps, y)!,
    brier: brier(ps, y)!,
    ece: ece(ps, y)!,
    costPerDecision: avg(preds.map((p) => p.costUsd)),
    latencyMs: avg(preds.map((p) => p.latencyMs)) + extraLatencyMs,
    parseFailures: preds.filter((p) => !p.parsed).length,
  };
}

// ── Pass 1 ──────────────────────────────────────────────────────────

export interface Pass1Result {
  reviewers: ReviewerRaw[];
  /** The budget ran out. If `extendedOnly`, every primary checkpoint finished and only extended ones are partial. */
  truncated: boolean;
  extendedOnly: boolean;
  /** extendedFirst only: every extended-eligible reviewer finished all levels; the cut fell on primary-only reviewers. */
  primaryTail: boolean;
  truncatedReason?: string;
  skipped: string[];
}

type Opts = LlmPredictorOptions;

async function computeLevel(
  opts: Opts,
  config: RunConfig,
  reviewer: string,
  hist: ReviewEvent[],
  test: ReviewEvent[],
  n: number,
): Promise<ReviewerRaw["levels"][number]> {
  const past = n === 0 ? [] : hist.slice(hist.length - n);
  const a = await mapPool(test, config.concurrency, (e) => predictFrontier(opts, past, e.pr, reviewer));
  const d = await mapPool(test, config.concurrency, (e) => predictPersonifyRaw(opts, past, e.pr, reviewer));
  const window = await mapPool(past, config.concurrency, async (e, j) => ({
    p: (await predictPersonifyRaw(opts, past.slice(0, j), e.pr, reviewer)).p,
    pa: (await predictFrontier(opts, past.slice(0, j), e.pr, reviewer)).p,
    y: (e.label === "approved" ? 1 : 0) as 0 | 1,
  }));
  return { a, d, window };
}

/**
 * Frontier-only level (no Personify prompt): (a)'s test scores plus the prequential (a)-style window scores.
 * This is all (f), (g) and (g0) need; it makes no engine+state calls.
 */
export async function computeFrontierLevel(
  opts: Opts,
  concurrency: number,
  reviewer: string,
  hist: ReviewEvent[],
  test: ReviewEvent[],
  n: number,
): Promise<{ a: Prediction[]; window: { pa: number; y: 0 | 1 }[] }> {
  const past = n === 0 ? [] : hist.slice(hist.length - n);
  const a = await mapPool(test, concurrency, (e) => predictFrontier(opts, past, e.pr, reviewer));
  const window = await mapPool(past, concurrency, async (e, j) => ({
    pa: (await predictFrontier(opts, past.slice(0, j), e.pr, reviewer)).p,
    y: (e.label === "approved" ? 1 : 0) as 0 | 1,
  }));
  return { a, window };
}

export interface PlanRow {
  n: number;
  reviewers: number;
  /** Upper bound on LLM calls (before the response cache). */
  calls: number;
}

/** Which reviewers run which levels, and a rough call count, with no LLM involved. */
export function planRun(histories: Map<string, ReviewEvent[]>, config: RunConfig): { chosen: string[]; rows: PlanRow[] } {
  const names = [...histories.keys()];
  const chosen = (config.maxReviewers ? shuffled(names, config.seed).slice(0, config.maxReviewers) : names).filter(
    (r) => histories.get(r)!.length >= config.testSize + 1,
  );
  const rows: PlanRow[] = [];
  const add = (n: number, who: string[]) => rows.push({ n, reviewers: who.length, calls: who.length * (2 * config.testSize + 2 * n) });
  for (const n of config.levels) add(n, chosen.filter((r) => histories.get(r)!.length - config.testSize >= n));
  for (const x of config.extended) add(x.n, chosen.filter((r) => extendedEligible(histories.get(r)!, config, x)));
  return { chosen, rows };
}

function extendedEligible(events: ReviewEvent[], config: RunConfig, x: ExtendedLevel): boolean {
  return (
    events.length >= x.minReviews &&
    events.filter((e) => e.label === "not_approved").length >= x.minMinority &&
    events.length - config.testSize >= x.n
  );
}

export async function collectPredictions(args: {
  histories: Map<string, ReviewEvent[]>;
  allEvents: ReviewEvent[];
  llm: MeteredLlm;
  config: RunConfig;
  log?: (m: string) => void;
}): Promise<Pass1Result> {
  const { config, llm } = args;
  const log = args.log ?? (() => {});
  const { chosen } = planRun(args.histories, config);
  const skipped = [...args.histories.keys()].filter((r) => args.histories.get(r)!.length < config.testSize + 1);
  const baseRate = new RepoBaseRate(args.allEvents);
  const opts: Opts = { llm, model: config.model, contextCap: config.contextCap };
  const out = new Map<string, ReviewerRaw>();
  const split = (r: string) => {
    const events = args.histories.get(r)!;
    return { hist: events.slice(0, events.length - config.testSize), test: events.slice(events.length - config.testSize), events };
  };
  const done = (): ReviewerRaw[] => chosen.filter((r) => out.has(r)).map((r) => out.get(r)!);

  const isExtendedEligible = (r: string) => config.extended.some((x) => extendedEligible(args.histories.get(r)!, config, x));
  const order = config.extendedFirst ? [...chosen.filter(isExtendedEligible), ...chosen.filter((r) => !isExtendedEligible(r))] : chosen;
  const fail = (e: BudgetExceededError, where: "primary" | "extended" | "tail", what: string): Pass1Result => {
    log(`budget exhausted ${what}; ${out.size} reviewers have results`);
    return { reviewers: done(), truncated: true, extendedOnly: where === "extended", primaryTail: where === "tail", truncatedReason: e.message, skipped };
  };

  // Phase 1: primary checkpoints (and, with extendedFirst, each eligible reviewer's extended ones right after).
  for (const reviewer of order) {
    const { hist, test, events } = split(reviewer);
    const cutoff = test[0]!.ts;
    const raw: ReviewerRaw = {
      reviewer,
      historyLen: hist.length,
      y: test.map((e) => (e.label === "approved" ? 1 : 0)),
      repos: test.map((e) => e.pr.repo),
      baseRate: test.map((e) => baseRate.predict(e.pr.repo, cutoff)),
      levels: {},
    };
    const inFirstGroup = config.extendedFirst && isExtendedEligible(reviewer);
    try {
      for (const n of config.levels.filter((l) => l <= hist.length)) raw.levels[n] = await computeLevel(opts, config, reviewer, hist, test, n);
      if (inFirstGroup) {
        for (const x of config.extended) if (extendedEligible(events, config, x)) raw.levels[x.n] = await computeLevel(opts, config, reviewer, hist, test, x.n);
      }
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        // The reviewer in flight is incomplete and dropped, so panels only contain complete reviewers.
        return fail(e, config.extendedFirst && !inFirstGroup ? "tail" : "primary", `at ${reviewer}`);
      }
      throw e;
    }
    out.set(reviewer, raw);
    log(`${reviewer}: ${inFirstGroup ? "all levels" : "primary"} done (${out.size}/${chosen.length}) spent $${llm.spent.toFixed(3)}`);
  }

  // Phase 2 (default order): extended checkpoints, bar-(a)/(b) subsets only.
  if (!config.extendedFirst) {
    for (const x of config.extended) {
      for (const reviewer of chosen) {
        const { hist, test, events } = split(reviewer);
        if (!extendedEligible(events, config, x)) continue;
        try {
          out.get(reviewer)!.levels[x.n] = await computeLevel(opts, config, reviewer, hist, test, x.n);
          log(`${reviewer}: n=${x.n} done, spent $${llm.spent.toFixed(3)}`);
        } catch (e) {
          if (e instanceof BudgetExceededError) return fail(e, "extended", `during extended level n=${x.n}`);
          throw e;
        }
      }
    }
  }
  return { reviewers: done(), truncated: false, extendedOnly: false, primaryTail: false, skipped };
}

// ── Pass 2 ──────────────────────────────────────────────────────────

const key = (user: string): CalibrationKey => ({ user, domain: BENCH_DOMAIN, question_type: "noul" });

/**
 * poolLevels: which of the other reviewers' windows feed the pooled prior (each reviewer contributes
 * their largest window among these levels). Pass the primary levels so the prior — and therefore every
 * primary number — does not depend on whether extended levels were run.
 */
export async function evaluate(
  reviewers: ReviewerRaw[],
  clock: () => number = () => performance.now(),
  poolLevels?: number[],
): Promise<ReviewerResult[]> {
  const results: ReviewerResult[] = [];
  for (const r of reviewers) {
    const cal = new HierarchicalCalibrator(); // (d): pooled prior + per-user correction, on engine+state raw scores
    const calPooled = new HierarchicalCalibrator(); // (f): pooled prior only, on the plain (a) raw scores
    for (const o of reviewers) {
      if (o.reviewer === r.reviewer) continue;
      const ns = Object.keys(o.levels).map(Number).filter((n) => !poolLevels || poolLevels.includes(n));
      if (ns.length === 0) continue;
      for (const { p, pa, y } of o.levels[Math.max(...ns)]!.window) {
        await cal.observe(key(o.reviewer), { type: "noul", p }, y === 1);
        await calPooled.observe(key(o.reviewer), { type: "noul", p: pa }, y === 1);
      }
    }
    await cal.refitPriors();
    await calPooled.refitPriors();

    // (g): hierarchical logistic on the plain (a) scores. a, b and the intercept variance τ² are fit on the *other*
    // reviewers' pooled windows (same windows as the pooled prior); this reviewer's intercept comes from their own
    // n-window only. No LLM calls: it reuses the cached (a) scores.
    const groupsG: LogisticGroup[] = [];
    for (const o of reviewers) {
      if (o.reviewer === r.reviewer) continue;
      const ns = Object.keys(o.levels).map(Number).filter((n) => !poolLevels || poolLevels.includes(n));
      if (ns.length === 0) continue;
      const w = o.levels[Math.max(...ns)]!.window;
      groupsG.push({ x: w.map((v) => logit(v.pa)), y: w.map((v) => v.y) });
    }
    const fitG = fitHierLogistic(groupsG);

    const levels: ReviewerResult["levels"] = {};
    for (const [nStr, lv] of Object.entries(r.levels)) {
      const n = Number(nStr);
      const k = key(`${r.reviewer}@${n}`);
      // (d) learns from this reviewer's n-window; (f) never sees it (its key has no observations → prior only).
      for (const { p, y } of lv.window) await cal.observe(k, { type: "noul", p }, y === 1);
      const t0 = clock();
      const calibrated: Prediction[] = [];
      for (const raw of lv.d) {
        const { answer } = await cal.calibrate(k, { type: "noul", p: raw.p });
        calibrated.push({ ...raw, p: (answer as { value: number }).value });
      }
      const calMs = (clock() - t0) / Math.max(1, lv.d.length);
      const pooledOnly: Prediction[] = [];
      for (const raw of lv.a) {
        const { answer } = await calPooled.calibrate(k, { type: "noul", p: raw.p });
        pooledOnly.push({ ...raw, p: (answer as { value: number }).value });
      }
      const u = reviewerIntercept(fitG, lv.window.map((w) => logit(w.pa)), lv.window.map((w) => w.y));
      const hier: Prediction[] = lv.a.map((raw) => ({ ...raw, p: predictLogistic(fitG, u, raw.p) }));
      // (g0): the same logistic with the reviewer intercept forced to 0, i.e. the pooled map alone. (g) − (g0) isolates the personal part.
      const hier0: Prediction[] = lv.a.map((raw) => ({ ...raw, p: predictLogistic(fitG, 0, raw.p) }));
      // (e): the reviewer's own Laplace-smoothed approve rate over the same n past reviews (0.5 when n = 0).
      const ownRate = (lv.window.reduce((s, w) => s + w.y, 0) + 1) / (lv.window.length + 2);
      const own: Prediction[] = r.y.map(() => ({ p: ownRate, costUsd: 0, latencyMs: 0, parsed: true }));
      levels[n] = {
        z: metricsFor(r.y.map(() => ALWAYS_APPROVE), r.y),
        c: metricsFor(r.baseRate, r.y),
        e: metricsFor(own, r.y),
        a: metricsFor(lv.a, r.y),
        f: metricsFor(pooledOnly, r.y),
        g: metricsFor(hier, r.y),
        g0: metricsFor(hier0, r.y),
        d0: metricsFor(lv.d, r.y),
        d: metricsFor(calibrated, r.y, calMs),
      };
    }
    results.push({
      reviewer: r.reviewer,
      testSize: r.y.length,
      testApprovalRate: avg(r.y),
      levels,
    });
  }
  return results;
}
