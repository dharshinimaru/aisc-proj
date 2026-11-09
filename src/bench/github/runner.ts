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
import { HierarchicalCalibrator, accuracy, brier, ece } from "../../core/calibration/index.js";
import type { CalibrationKey } from "../../shared/decision.js";
import { BudgetExceededError, type MeteredLlm } from "./llm.js";
import { BENCH_DOMAIN } from "./lessons.js";
import { predictFrontier, predictPersonifyRaw, RepoBaseRate, type LlmPredictorOptions, type Prediction } from "./predictors.js";
import { mapPool, shuffled } from "./stats.js";
import type { ReviewEvent } from "./types.js";

export interface RunConfig {
  levels: number[];
  testSize: number;
  contextCap: number;
  model: string;
  maxReviewers?: number;
  concurrency: number;
  seed: number;
}

export const DEFAULT_CONFIG: RunConfig = {
  levels: [0, 10, 50, 200],
  testSize: 30,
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
      window: { p: number; y: 0 | 1 }[]; // prequential raw scores over the n-window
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
  levels: Record<number, { z: Metrics; c: Metrics; a: Metrics; d0: Metrics; d: Metrics }>;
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
  truncated: boolean;
  truncatedReason?: string;
  skipped: string[];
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
  const names = [...args.histories.keys()];
  const chosen = config.maxReviewers ? shuffled(names, config.seed).slice(0, config.maxReviewers) : names;
  const baseRate = new RepoBaseRate(args.allEvents);
  const opts: LlmPredictorOptions = { llm, model: config.model, contextCap: config.contextCap };
  const out: ReviewerRaw[] = [];
  const skipped: string[] = [];

  for (const reviewer of chosen) {
    const events = args.histories.get(reviewer)!;
    if (events.length < config.testSize + 1) {
      skipped.push(reviewer);
      continue;
    }
    const hist = events.slice(0, events.length - config.testSize);
    const test = events.slice(events.length - config.testSize);
    const cutoff = test[0]!.ts;
    try {
      const raw: ReviewerRaw = {
        reviewer,
        historyLen: hist.length,
        y: test.map((e) => (e.label === "approved" ? 1 : 0)),
        repos: test.map((e) => e.pr.repo),
        baseRate: test.map((e) => baseRate.predict(e.pr.repo, cutoff)),
        levels: {},
      };
      for (const n of config.levels.filter((l) => l <= hist.length)) {
        const past = n === 0 ? [] : hist.slice(hist.length - n);
        const [a, d, window] = [
          await mapPool(test, config.concurrency, (e) => predictFrontier(opts, past, e.pr, reviewer)),
          await mapPool(test, config.concurrency, (e) => predictPersonifyRaw(opts, past, e.pr, reviewer)),
          await mapPool(past, config.concurrency, async (e, j) => ({
            p: (await predictPersonifyRaw(opts, past.slice(0, j), e.pr, reviewer)).p,
            y: (e.label === "approved" ? 1 : 0) as 0 | 1,
          })),
        ];
        raw.levels[n] = { a, d, window };
      }
      out.push(raw);
      log(`${reviewer}: done (${out.length}/${chosen.length}) spent $${llm.spent.toFixed(3)}`);
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        log(`budget exhausted at ${reviewer}; reporting ${out.length} completed reviewers`);
        return { reviewers: out, truncated: true, truncatedReason: e.message, skipped };
      }
      throw e;
    }
  }
  return { reviewers: out, truncated: false, skipped };
}

// ── Pass 2 ──────────────────────────────────────────────────────────

const key = (user: string): CalibrationKey => ({ user, domain: BENCH_DOMAIN, question_type: "noul" });

export async function evaluate(reviewers: ReviewerRaw[], clock: () => number = () => performance.now()): Promise<ReviewerResult[]> {
  const results: ReviewerResult[] = [];
  for (const r of reviewers) {
    const cal = new HierarchicalCalibrator();
    // Pooled prior from everyone else's largest window (their own history only, never test points).
    for (const o of reviewers) {
      if (o.reviewer === r.reviewer) continue;
      const ns = Object.keys(o.levels).map(Number);
      if (ns.length === 0) continue;
      for (const { p, y } of o.levels[Math.max(...ns)]!.window) await cal.observe(key(o.reviewer), { type: "noul", p }, y === 1);
    }
    await cal.refitPriors();

    const levels: ReviewerResult["levels"] = {};
    for (const [nStr, lv] of Object.entries(r.levels)) {
      const n = Number(nStr);
      const k = key(`${r.reviewer}@${n}`);
      for (const { p, y } of lv.window) await cal.observe(k, { type: "noul", p }, y === 1);
      const t0 = clock();
      const calibrated: Prediction[] = [];
      for (const raw of lv.d) {
        const { answer } = await cal.calibrate(k, { type: "noul", p: raw.p });
        calibrated.push({ ...raw, p: (answer as { value: number }).value });
      }
      const calMs = (clock() - t0) / Math.max(1, lv.d.length);
      levels[n] = {
        z: metricsFor(r.y.map(() => ALWAYS_APPROVE), r.y),
        c: metricsFor(r.baseRate, r.y),
        a: metricsFor(lv.a, r.y),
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
