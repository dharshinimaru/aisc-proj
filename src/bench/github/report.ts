/** Aggregation, the Phase 1 gate verdict, and report rendering. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Metrics, ReviewerResult, RunConfig } from "./runner.js";
import { bootstrapMeanCI, mean } from "./stats.js";

export type PredictorKey = "z" | "c" | "a" | "d0" | "d";
export const PREDICTOR_ORDER: PredictorKey[] = ["z", "c", "a", "d0", "d"];
export const PREDICTOR_LABEL: Record<PredictorKey, string> = {
  z: "(z) always-approve (p = 1)",
  c: "(c) per-repo base rate",
  a: "(a) frontier LLM + history",
  d0: "(d′) Personify engine + verified state, uncalibrated",
  d: "(d) Personify: engine + state + per-user calibration",
};

export interface Agg {
  accuracy: number;
  brier: number;
  ece: number;
  costPerDecision: number;
  latencyMs: number;
  parseFailures: number;
}

export interface Paired {
  mean: number;
  lo: number;
  hi: number;
}

export interface LevelReport {
  n: number;
  reviewers: number;
  /** Mean share of test points labelled approved: what always-approve scores as accuracy. */
  approveRate: number;
  predictors: Record<PredictorKey, Agg>;
  /** (d) minus (a), per reviewer, then averaged. Negative = Personify better. */
  eceDiff: Paired;
  brierDiff: Paired;
  /** reviewers where (d) has strictly lower ECE / higher ECE than (a) */
  dWinsEce: number;
  aWinsEce: number;
}

export type GateStatus = "pass" | "fail" | "inconclusive" | "underpowered";
export interface GateLevel {
  n: number;
  status: GateStatus;
  reviewers: number;
  detail: string;
}
export interface Gate {
  verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
  question: string;
  rule: string;
  levels: GateLevel[];
  summary: string;
}

export interface Report {
  generatedAt: string;
  /** Set on interim reports (e.g. extended checkpoints still running); shown as a banner. */
  interim?: string;
  config: RunConfig & { maxCostUsd: number };
  collected: {
    reviewersEligible: number;
    reviewersEvaluated: number;
    reviewsTotal: number;
    /** Reviewers meeting each bar, over the cached data: (a) ≥230 & ≥10, (b) ≥100 & ≥10, (c) ≥50 & ≥5 (reviews & not_approved). */
    bars: { a: number; b: number; c: number };
    /** First N unique PRs used per repo file (a pinned snapshot), or null for everything cached. */
    loadCap: number | null;
  };
  spendUsd: number;
  llmCalls: { fresh: number; cached: number };
  truncated: boolean;
  /** Budget ran out after every primary checkpoint finished; only extended ones are partial. */
  truncatedExtendedOnly: boolean;
  truncatedReason?: string;
  /** Primary checkpoints: every eligible reviewer with enough history. The gate reads these. */
  levels: LevelReport[];
  /** Extended checkpoints: bar-(a)/(b) subsets only, reported separately and not part of the gate. */
  extendedLevels: LevelReport[];
  gate: Gate;
  perReviewer: ReviewerResult[];
  notes: string[];
}

export const GATE_LEVELS = [25, 50];
export const GATE_MIN_REVIEWERS = 50;
export const BRIER_TOLERANCE = 0.002;

const aggOf = (ms: Metrics[]): Agg => ({
  accuracy: mean(ms.map((m) => m.accuracy)),
  brier: mean(ms.map((m) => m.brier)),
  ece: mean(ms.map((m) => m.ece)),
  costPerDecision: mean(ms.map((m) => m.costPerDecision)),
  latencyMs: mean(ms.map((m) => m.latencyMs)),
  parseFailures: ms.reduce((s, m) => s + m.parseFailures, 0),
});

const paired = (diffs: number[]): Paired => ({ mean: mean(diffs), ...bootstrapMeanCI(diffs) });

export function aggregate(results: ReviewerResult[], levels: number[]): LevelReport[] {
  const out: LevelReport[] = [];
  for (const n of levels) {
    const rows = results.filter((r) => r.levels[n]);
    if (rows.length === 0) continue;
    const at = (r: ReviewerResult) => r.levels[n]!;
    const eceDiffs = rows.map((r) => at(r).d.ece - at(r).a.ece);
    out.push({
      n,
      reviewers: rows.length,
      approveRate: mean(rows.map((r) => r.testApprovalRate)),
      predictors: {
        z: aggOf(rows.map((r) => at(r).z)),
        c: aggOf(rows.map((r) => at(r).c)),
        a: aggOf(rows.map((r) => at(r).a)),
        d0: aggOf(rows.map((r) => at(r).d0)),
        d: aggOf(rows.map((r) => at(r).d)),
      },
      eceDiff: paired(eceDiffs),
      brierDiff: paired(rows.map((r) => at(r).d.brier - at(r).a.brier)),
      dWinsEce: eceDiffs.filter((x) => x < 0).length,
      aWinsEce: eceDiffs.filter((x) => x > 0).length,
    });
  }
  return out;
}

/**
 * Phase 1 gate: does Personify (d) beat the frontier LLM given the same history (a), on per-user calibration?
 *
 * Evaluated at n = 25 and n = 50 past outcomes (n = 0 and 10 are warm-up; n = 100 and 200 are reported
 * separately for the small bar-(a)/(b) subsets and are too few reviewers to gate on).
 * A level PASSES when mean per-reviewer ECE(d) − ECE(a) < 0 with the 95% paired-bootstrap CI
 * (resampling reviewers) entirely below 0, and Brier(d) is not worse than Brier(a) by more than 0.002.
 * It FAILS when the mean ECE difference is ≥ 0, or Brier is worse by more than the tolerance.
 * Fewer than 50 reviewers at a level → UNDERPOWERED (Phase 1 DoD requires ≥ 50 reviewers).
 * Overall: any FAIL → FAIL; all PASS → PASS; otherwise INCONCLUSIVE.
 */
export function gate(levels: LevelReport[], opts = { gateLevels: GATE_LEVELS, minReviewers: GATE_MIN_REVIEWERS }): Gate {
  const question = "Does Personify (d) beat a frontier LLM given the same history (a) on per-user calibration?";
  const rule =
    `At n ∈ {${opts.gateLevels.join(", ")}}: mean per-reviewer ECE(d) − ECE(a) < 0 with 95% bootstrap CI upper bound < 0, ` +
    `and Brier(d) − Brier(a) ≤ ${BRIER_TOLERANCE}; ≥ ${opts.minReviewers} reviewers per level. Any level failing → FAIL; all passing → PASS; else INCONCLUSIVE.`;
  const gl: GateLevel[] = [];
  for (const n of opts.gateLevels) {
    const l = levels.find((x) => x.n === n);
    if (!l) {
      gl.push({ n, status: "underpowered", reviewers: 0, detail: "no reviewers reached this level" });
      continue;
    }
    const d = `ΔECE ${l.eceDiff.mean.toFixed(4)} [${l.eceDiff.lo.toFixed(4)}, ${l.eceDiff.hi.toFixed(4)}], ΔBrier ${l.brierDiff.mean.toFixed(4)}, (d) lower ECE for ${l.dWinsEce}/${l.reviewers} reviewers`;
    let status: GateStatus;
    if (l.eceDiff.mean >= 0 || l.brierDiff.mean > BRIER_TOLERANCE) status = "fail";
    else if (l.reviewers < opts.minReviewers) status = "underpowered";
    else if (l.eceDiff.hi < 0) status = "pass";
    else status = "inconclusive";
    gl.push({ n, status, reviewers: l.reviewers, detail: d });
  }
  const anyFail = gl.some((g) => g.status === "fail");
  const allPass = gl.length > 0 && gl.every((g) => g.status === "pass");
  const verdict = anyFail ? "FAIL" : allPass ? "PASS" : "INCONCLUSIVE";
  const why = gl.map((g) => `n=${g.n}: ${g.status} (${g.reviewers} reviewers)`).join("; ");
  return { verdict, question, rule, levels: gl, summary: `${verdict} — ${why}` };
}

// ── Rendering ───────────────────────────────────────────────────────

const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "–");
const usd = (x: number) => (x === 0 ? "$0" : `$${x < 0.01 ? x.toFixed(5) : x.toFixed(4)}`);

function levelTable(L: string[], levels: LevelReport[]): void {
  L.push("| n past | reviewers | approve rate | predictor | Brier | ECE | cost / decision | latency ms | accuracy (secondary) |", "|---:|---:|---:|---|---:|---:|---:|---:|---:|");
  for (const l of levels) {
    PREDICTOR_ORDER.forEach((k, i) => {
      const a = l.predictors[k];
      L.push(`| ${i === 0 ? l.n : ""} | ${i === 0 ? l.reviewers : ""} | ${i === 0 ? f(l.approveRate, 2) : ""} | ${PREDICTOR_LABEL[k]} | ${f(a.brier)} | ${f(a.ece)} | ${usd(a.costPerDecision)} | ${f(a.latencyMs, 0)} | ${f(a.accuracy)} |`);
    });
  }
}

function pairedTable(L: string[], levels: LevelReport[]): void {
  L.push("| n past | reviewers | ΔECE (d−a) [95% CI] | ΔBrier (d−a) [95% CI] | (d) better / (a) better on ECE |", "|---:|---:|---|---|---:|");
  for (const l of levels) {
    L.push(`| ${l.n} | ${l.reviewers} | ${f(l.eceDiff.mean, 4)} [${f(l.eceDiff.lo, 4)}, ${f(l.eceDiff.hi, 4)}] | ${f(l.brierDiff.mean, 4)} [${f(l.brierDiff.lo, 4)}, ${f(l.brierDiff.hi, 4)}] | ${l.dWinsEce} / ${l.aWinsEce} |`);
  }
}

export function renderMarkdown(r: Report): string {
  const L: string[] = [];
  L.push("# Personify — GitHub PR review benchmark", "");
  if (r.interim) L.push(`> **INTERIM REPORT.** ${r.interim}`, "");
  L.push(`Generated ${r.generatedAt}. Model: \`${r.config.model}\` for both (a) and (d). Data: ${r.collected.loadCap ? `first ${r.collected.loadCap} PRs per repo (pinned snapshot)` : "everything cached"}. Reviewers evaluated: ${r.collected.reviewersEvaluated} of ${r.collected.reviewersEligible} eligible (bars over the cached data: (a) ≥230 reviews & ≥10 not-approved: ${r.collected.bars.a}; (b) ≥100 & ≥10: ${r.collected.bars.b}; (c) ≥50 & ≥5: ${r.collected.bars.c}). Spend: ${usd(r.spendUsd)} of ${usd(r.config.maxCostUsd)} (${r.llmCalls.fresh} fresh calls, ${r.llmCalls.cached} cached).`, "");
  if (r.truncated) {
    L.push(r.truncatedExtendedOnly
      ? `> **Truncated:** ${r.truncatedReason ?? "budget exhausted"}. All primary checkpoints completed; the extended (n ≥ 100) checkpoints are partial.`
      : `> **Truncated:** ${r.truncatedReason ?? "budget exhausted"}. Only reviewers whose primary checkpoints completed are included.`, "");
  }
  L.push(`## Phase 1 gate: **${r.gate.verdict}**`, "", `*${r.gate.question}*`, "", r.gate.summary, "");
  for (const g of r.gate.levels) L.push(`- n=${g.n}: **${g.status}** — ${g.detail}`);
  L.push("", `Rule: ${r.gate.rule}`, "");

  L.push("## Learning curves", "", "Primary metrics are per-user **ECE** and **Brier** (lower is better), computed per reviewer on the test window (10 equal-width bins for ECE) and then averaged. Accuracy is secondary: when most reviews are approvals, always-approve already scores high accuracy, so accuracy alone says little about whether a predictor knows this reviewer.", "");
  levelTable(L, r.levels);
  L.push("", "## (d) vs (a), paired by reviewer", "", "Per-reviewer difference, averaged; 95% percentile-bootstrap CI over reviewers. Negative = Personify better.", "");
  pairedTable(L, r.levels);

  if (r.extendedLevels.length > 0) {
    L.push("", "## Extended checkpoints (bar-(a)/(b) subsets, reported separately)", "", "n = 100 runs only for reviewers meeting bar (b) with enough history; n = 200 only for bar (a). These are different, smaller, higher-volume reviewer sets than the primary table, so do not read them as a continuation of the same curve.", "");
    levelTable(L, r.extendedLevels);
    L.push("");
    pairedTable(L, r.extendedLevels);
  }
  const all = [...r.levels, ...r.extendedLevels];
  const fails = all.reduce((s, l) => s + l.predictors.a.parseFailures + l.predictors.d.parseFailures, 0);
  L.push("", `Unparseable LLM answers (fallback used): ${fails}.`, "", "## Notes and caveats", "");
  for (const n of r.notes) L.push(`- ${n}`);
  L.push("");
  return L.join("\n");
}

export function writeReport(dir: string, r: Report): { json: string; md: string } {
  mkdirSync(dir, { recursive: true });
  const json = join(dir, "report.json");
  const md = join(dir, "report.md");
  writeFileSync(json, JSON.stringify(r, null, 2));
  writeFileSync(md, renderMarkdown(r));
  return { json, md };
}
