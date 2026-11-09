/** npm run bench:github -- --max-cost <usd> [--dir data/bench] [--model …] [--reviewers N] … */
import { createAnthropicBenchLlm } from "./llm.js";
import { runGithubBench } from "./bench.js";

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

const maxCost = numFlag("max-cost");
if (maxCost === undefined) {
  console.error("usage: npm run bench:github -- --max-cost <usd> [--dir data/bench] [--model claude-haiku-5-5] [--reviewers N] [--test-size 30] [--context-cap 100] [--concurrency 8] [--min-reviews 230] [--min-minority 10]");
  console.error("--max-cost is required: the run makes many paid LLM calls and stops when this budget is spent.");
  process.exit(2);
}
const dir = flag("dir") ?? "data/bench";
const levels = flag("levels")?.split(",").map(Number);

const report = await runGithubBench({
  dir,
  llm: createAnthropicBenchLlm(),
  maxCostUsd: maxCost,
  minReviews: numFlag("min-reviews"),
  minMinority: numFlag("min-minority"),
  config: {
    ...(flag("model") ? { model: flag("model")! } : {}),
    ...(numFlag("reviewers") ? { maxReviewers: numFlag("reviewers")! } : {}),
    ...(numFlag("test-size") ? { testSize: numFlag("test-size")! } : {}),
    ...(numFlag("context-cap") ? { contextCap: numFlag("context-cap")! } : {}),
    ...(numFlag("concurrency") ? { concurrency: numFlag("concurrency")! } : {}),
    ...(levels ? { levels } : {}),
  },
  log: (m) => console.error(m),
});
console.log(`Gate: ${report.gate.summary}`);
console.log(`Spend: $${report.spendUsd.toFixed(4)} of $${maxCost}${report.truncated ? " (truncated)" : ""}`);
console.log(`Wrote ${dir}/report.json and ${dir}/report.md`);
if (report.collected.reviewersEvaluated === 0) {
  console.error("No reviewers evaluated. Run `npm run bench:collect` first (or lower --min-reviews).");
  process.exit(1);
}
