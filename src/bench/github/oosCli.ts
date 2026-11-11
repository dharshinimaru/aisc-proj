/** npm run bench:oos -- --max-cost <usd> [--dry-run] [--train-dir data/bench] [--test-dir data/bench-oos] ...
 *  Out-of-sample confirmation of (g) vs (f). See oos.ts for what is frozen. */
import { createAnthropicBenchLlm } from "./llm.js";
import { estimateOos, runOutOfSample, type OosOptions } from "./oos.js";

const flag = (n: string): string | undefined => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const num = (n: string): number | undefined => (flag(n) === undefined ? undefined : Number(flag(n)));

const base = {
  trainDir: flag("train-dir") ?? "data/bench",
  trainLoadCap: num("train-load-cap") ?? 3000,
  testDir: flag("test-dir") ?? "data/bench-oos",
  testLoadCap: num("test-load-cap"),
  minReviews: num("min-reviews") ?? 50,
  minMinority: num("min-minority") ?? 5,
  // contextCap 200 matches the discovery run's final configuration, so n = 200 is distinct from n = 100.
  config: { contextCap: num("context-cap") ?? 200, ...(flag("model") ? { model: flag("model")! } : {}), ...(num("concurrency") ? { concurrency: num("concurrency")! } : {}) },
};

if (process.argv.includes("--dry-run")) {
  const e = await estimateOos({ ...base, llm: { complete: async () => { throw new Error("dry run makes no API calls"); } }, maxCostUsd: 0 });
  console.log(`discovery reviewers training the frozen fit: ${e.plan.trainReviewers}`);
  console.log(`new reviewers eligible: ${e.plan.eligible} (excluded for overlap with the discovery snapshot: ${e.plan.excludedForOverlap})`);
  for (const l of e.plan.levels) console.log(`  n=${l.n}: ${l.reviewers} reviewers`);
  console.log(`CACHE-AWARE estimate: $${e.estimatedUsd.toFixed(2)} for ${e.freshCalls} fresh calls (${e.cachedCalls} cached). No API calls were made.`);
  process.exit(0);
}

const maxCost = num("max-cost");
if (maxCost === undefined) {
  console.error("usage: npm run bench:oos -- --max-cost <usd> [--dry-run] [--train-dir data/bench] [--test-dir data/bench-oos] [--context-cap 200] [--min-reviews 50] [--min-minority 5]");
  process.exit(2);
}
const opts: OosOptions = { ...base, llm: createAnthropicBenchLlm(), maxCostUsd: maxCost, log: (m) => console.error(m) };
const r = await runOutOfSample(opts);
console.log(`(g) vs (f), out of sample: ${r.gate.summary}`);
console.log(`(g) vs (g0), out of sample: ${r.gateIntercept.summary}`);
console.log(`Spend: $${r.spendUsd.toFixed(4)} of $${maxCost}${r.truncated ? " (truncated)" : ""}`);
console.log(`Wrote ${base.testDir}/report-oos.json and report-oos.md`);
