/** npm run bench:stats -- [--dir data/bench] [--min-reviews 230] [--min-minority 10]
 *  Reads the collected cache (no network, no LLM) and reports how many reviewers qualify. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadEvents, newLabelStats, reviewerHistories } from "./dataset.js";

const flag = (n: string): string | undefined => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const dir = flag("dir") ?? "data/bench";
const minReviews = Number(flag("min-reviews") ?? 230);
const minMinority = Number(flag("min-minority") ?? 10);

const loadCap = flag("load-cap") ? Number(flag("load-cap")) : undefined;
const stats = newLabelStats();
const events = loadEvents(dir, stats, loadCap);
const files = existsSync(join(dir, "prs")) ? readdirSync(join(dir, "prs")).filter((f) => f.endsWith(".jsonl")) : [];

const per = new Map<string, { n: number; minority: number; repos: Set<string> }>();
for (const e of events) {
  const p = per.get(e.reviewer) ?? { n: 0, minority: 0, repos: new Set<string>() };
  p.n++;
  if (e.label === "not_approved") p.minority++;
  p.repos.add(e.pr.repo);
  per.set(e.reviewer, p);
}
const all = [...per.entries()];
const count = (r: number, m: number) => all.filter(([, p]) => p.n >= r && p.minority >= m).length;

console.log(`repos with data: ${files.length}`);
console.log(`labelled (reviewer, PR) pairs: ${stats.labeled}  approved ${stats.approved}  not_approved ${stats.notApproved} (${((100 * stats.notApproved) / Math.max(1, stats.labeled)).toFixed(1)}%)`);
console.log(`dropped: approved-then-requested ${stats.dropped.approved_then_requested}, no verdict ${stats.dropped.no_verdict}`);
console.log(`distinct reviewers: ${all.length}`);
console.log("");
console.log(`QUALIFYING (≥${minReviews} labelled reviews AND ≥${minMinority} not_approved): ${reviewerHistories(events, minReviews, minMinority).size}`);
console.log("");
console.log("sensitivity (reviewers meeting reviews ≥ R and not_approved ≥ M):");
const Rs = [100, 150, 200, 230];
const Ms = [1, 5, 10, 20];
console.log(["R\\M", ...Ms.map((m) => `M≥${m}`)].join("\t"));
for (const r of Rs) console.log([`R≥${r}`, ...Ms.map((m) => String(count(r, m)))].join("\t"));
console.log("");
console.log("top reviewers by labelled reviews:");
for (const [name, p] of all.sort((a, b) => b[1].n - a[1].n).slice(0, 10)) {
  console.log(`  ${name}: ${p.n} reviews, ${p.minority} not_approved (${((100 * p.minority) / p.n).toFixed(0)}%), ${p.repos.size} repo(s)`);
}
