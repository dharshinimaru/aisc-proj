import { collect } from "./collect.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const result = await collect({
  dir: arg("dir") ?? "data/bench",
  repos: arg("repos")?.split(",").map((s) => s.trim()).filter(Boolean),
  targetReviewers: arg("target") ? Number(arg("target")) : undefined,
  minReviews: arg("min-reviews") ? Number(arg("min-reviews")) : undefined,
  minMinority: arg("min-minority") ? Number(arg("min-minority")) : undefined,
  concurrency: arg("concurrency") ? Number(arg("concurrency")) : undefined,
  minMergedPrs: arg("min-merged-prs") ? Number(arg("min-merged-prs")) : undefined,
  maxPrsPerRepo: arg("max-prs-per-repo") ? Number(arg("max-prs-per-repo")) : undefined,
  maxRepos: arg("max-repos") ? Number(arg("max-repos")) : undefined,
  log: (m) => console.error(m),
});
console.log(JSON.stringify(result, null, 2));
