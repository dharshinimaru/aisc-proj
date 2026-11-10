/** npm run bench:github -- --max-cost <usd> [--dir data/bench] [--model …] [--reviewers N] … */
import { createAnthropicBenchLlm } from "./llm.js";
import { planFromDir, runGithubBench } from "./bench.js";
import type { ExtendedLevel } from "./runner.js";

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const numFlag = (name: string): number | undefined => {
  const v = flag(name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number`);
  return n;
};

const USAGE =
  "usage: npm run bench:github -- --max-cost <usd> [--dry-run] [--dir data/bench] [--model claude-haiku-5-5] [--reviewers N]\n" +
  "  [--test-size 25] [--context-cap 100] [--concurrency 8] [--min-reviews 230] [--min-minority 10]\n" +
  "  [--extended-first | --no-auto-extended-first] [--load-cap N] [--interim <text>] [--levels 0,10,25,50] [--extended 100:100:10,200:230:10 | none]   (extended = n:minReviews:minMinority)";

const parseExtended = (v: string | undefined): ExtendedLevel[] | undefined => {
  if (v === undefined) return undefined;
  if (v === "none") return [];
  return v.split(",").map((t) => {
    const [n, r, m] = t.split(":").map(Number);
    if (![n, r, m].every((x) => Number.isFinite(x))) throw new Error(`bad --extended entry "${t}" (want n:minReviews:minMinority)`);
    return { n: n!, minReviews: r!, minMinority: m! };
  });
};

const dir = flag("dir") ?? "data/bench";
const levels = flag("levels")?.split(",").map(Number);
const extended = parseExtended(flag("extended"));
const loadCap = numFlag("load-cap");
const interim = flag("interim");
const extendedFirst = process.argv.includes("--extended-first");
const autoExtendedFirst = !process.argv.includes("--no-auto-extended-first");
const minReviews = numFlag("min-reviews") ?? 230;
const minMinority = numFlag("min-minority") ?? 10;
const config = {
  ...(flag("model") ? { model: flag("model")! } : {}),
  ...(numFlag("reviewers") ? { maxReviewers: numFlag("reviewers")! } : {}),
  ...(numFlag("test-size") ? { testSize: numFlag("test-size")! } : {}),
  ...(numFlag("context-cap") ? { contextCap: numFlag("context-cap")! } : {}),
  ...(numFlag("concurrency") ? { concurrency: numFlag("concurrency")! } : {}),
  ...(levels ? { levels } : {}),
  ...(extended ? { extended } : {}),
  ...(extendedFirst ? { extendedFirst: true } : {}),
};

if (process.argv.includes("--dry-run")) {
  const plan = await planFromDir(dir, minReviews, minMinority, config, loadCap);
  console.log(`eligible reviewers: ${plan.reviewers}`);
  for (const r of plan.rows) console.log(`  n=${r.n}: ${r.reviewers} reviewers, ≤ ${r.calls} LLM calls`);
  console.log(`rough cost estimate ignoring the cache: $${plan.estimatedUsd.toFixed(2)}`);
  console.log(`CACHE-AWARE estimate: $${plan.fresh.estimatedUsd.toFixed(2)} for ${plan.fresh.freshCalls} fresh calls (${plan.fresh.cachedCalls} served from cache). No LLM calls were made.`);
  process.exit(0);
}

const maxCost = numFlag("max-cost");
if (maxCost === undefined) {
  console.error(USAGE);
  console.error("--max-cost is required: the run makes many paid LLM calls and stops when this budget is spent.");
  process.exit(2);
}

const report = await runGithubBench({
  dir,
  llm: createAnthropicBenchLlm(),
  maxCostUsd: maxCost,
  minReviews,
  minMinority,
  loadCap,
  interim,
  autoExtendedFirst,
  config,
  log: (m) => console.error(m),
});
console.log(`Personal beats pooled: ${report.gatePersonal.summary}`);
console.log(`Personal intercept, (g) vs (g0), exploratory: ${report.gateIntercept.summary}`);
console.log(`Calibrated beats raw: ${report.gate.summary}`);
console.log(`Spend: $${report.spendUsd.toFixed(4)} of $${maxCost}${report.truncated ? " (truncated)" : ""}`);
console.log(`Wrote ${dir}/report.json and ${dir}/report.md`);
if (report.collected.reviewersEvaluated === 0) {
  console.error("No reviewers evaluated. Run `npm run bench:collect` first (or lower --min-reviews).");
  process.exit(1);
}
