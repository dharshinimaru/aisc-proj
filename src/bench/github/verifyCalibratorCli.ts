/**
 * npm run bench:verify-calibrator — checks that the production LogisticCalibrator reproduces benchmark predictor
 * (g0) on the real cached data, reviewer by reviewer, with no API calls (every score comes from the response cache).
 */
import { join } from "node:path";
import { HierarchicalCalibrator, LogisticCalibrator } from "../../core/calibration/index.js";
import { loadEvents, reviewerHistories } from "./dataset.js";
import { meteredLlm } from "./llm.js";
import { BENCH_DOMAIN } from "./lessons.js";
import type { Prediction } from "./predictors.js";
import { collectPredictions, DEFAULT_CONFIG, evaluate, metricsFor } from "./runner.js";

const flag = (n: string) => (process.argv.indexOf(`--${n}`) >= 0 ? process.argv[process.argv.indexOf(`--${n}`) + 1] : undefined);
const dir = flag("dir") ?? "data/bench";
const config = { ...DEFAULT_CONFIG, extended: [], contextCap: Number(flag("context-cap") ?? 200) };
const events = loadEvents(dir, undefined, Number(flag("load-cap") ?? 3000));
const histories = reviewerHistories(events, 50, 5);

const llm = meteredLlm(
  { complete: async () => { throw new Error("verification must be served entirely from the response cache"); } },
  { maxCostUsd: 0, cachePath: join(dir, "llm-cache.jsonl"), persist: false },
);
const pass1 = await collectPredictions({ histories, allEvents: events, llm, config });
const benchmark = await evaluate(pass1.reviewers, () => 0, config.levels);
console.log(`reviewers: ${pass1.reviewers.length}; fresh API calls: ${llm.calls.fresh}; served from cache: ${llm.calls.cached}`);

const key = (user: string) => ({ user, domain: BENCH_DOMAIN, question_type: "noul" as const });
let worst = 0;
const rows: Record<number, { raw: number[]; prod: number[]; g0: number[]; full: number[] }> = {};
for (const r of pass1.reviewers) {
  const cal = new LogisticCalibrator({ autoRefitEvery: 0 });
  for (const o of pass1.reviewers) {
    if (o.reviewer === r.reviewer) continue;
    const ns = Object.keys(o.levels).map(Number).filter((n) => config.levels.includes(n));
    for (const w of o.levels[Math.max(...ns)]!.window) await cal.observe(key(o.reviewer), { type: "noul", p: w.pa }, w.y === 1);
  }
  await cal.refitPriors();
  // The production calibrator = this pooled map + the per-user correction, trained the same leave-one-reviewer-out way.
  const pooledHier: HierarchicalCalibrator[] = []; // kept alive only for the loop below
  const mine = benchmark.find((b) => b.reviewer === r.reviewer)!;
  for (const [nStr, lv] of Object.entries(r.levels)) {
    const n = Number(nStr);
    const preds: Prediction[] = [];
    for (const raw of lv.a) preds.push({ ...raw, p: ((await cal.calibrate(key(r.reviewer), { type: "noul", p: raw.p })).answer as { value: number }).value });
    const prod = metricsFor(preds, r.y);
    const full = new HierarchicalCalibrator({ prior: "logistic", pooledRefitEvery: 0 });
    for (const o of pass1.reviewers) {
      if (o.reviewer === r.reviewer) continue;
      const ns = Object.keys(o.levels).map(Number).filter((m) => config.levels.includes(m));
      for (const w of o.levels[Math.max(...ns)]!.window) await full.observe(key(o.reviewer), { type: "noul", p: w.pa }, w.y === 1);
    }
    await full.refitPriors();
    for (const w of lv.window) await full.observe(key(`${r.reviewer}@${n}`), { type: "noul", p: w.pa }, w.y === 1);
    const fullPreds: Prediction[] = [];
    for (const raw of lv.a) fullPreds.push({ ...raw, p: ((await full.calibrate(key(`${r.reviewer}@${n}`), { type: "noul", p: raw.p })).answer as { value: number }).value });
    pooledHier.length = 0;
    const g0 = mine.levels[n]!.g0;
    worst = Math.max(worst, Math.abs(prod.brier - g0.brier));
    (rows[n] ??= { raw: [], prod: [], g0: [], full: [] }).raw.push(mine.levels[n]!.a.brier);
    rows[n]!.full.push(metricsFor(fullPreds, r.y).brier);
    rows[n]!.prod.push(prod.brier);
    rows[n]!.g0.push(g0.brier);
  }
}
const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
console.log("n\treviewers\tBrier raw LLM (a)\tpooled logistic (g0)\tproduction = pooled logistic + per-user correction");
for (const [n, v] of Object.entries(rows)) console.log(`${n}\t${v.raw.length}\t${mean(v.raw).toFixed(4)}\t${mean(v.g0).toFixed(4)}\t${mean(v.full).toFixed(4)}`);
console.log(`max per-reviewer |production − (g0)| Brier difference: ${worst.toExponential(2)}`);
process.exit(worst < 1e-9 && llm.calls.fresh === 0 ? 0 : 1);
