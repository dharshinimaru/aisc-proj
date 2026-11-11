/** Aggregation, the two Phase 1 verdicts, and report rendering. Brier is the primary metric; ECE is secondary. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Metrics, ReviewerResult, RunConfig } from "./runner.js";
import { bootstrapMeanCI, mean } from "./stats.js";

export type PredictorKey = "z" | "c" | "e" | "a" | "f" | "g0" | "g" | "d0" | "d";
export const PREDICTOR_ORDER: PredictorKey[] = ["z", "c", "e", "a", "f", "g0", "g", "d0", "d"];
export const PREDICTOR_LABEL: Record<PredictorKey, string> = {
  z: "(z) always-approve (p = 1)",
  c: "(c) per-repo base rate",
  e: "(e) reviewer's own approve rate, last n reviews",
  a: "(a) frontier LLM + history",
  f: "(f) frontier LLM + pooled calibration only",
  g0: "(g0) logistic, pooled a, b only (intercept forced to 0)",
  g: "(g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept",
  d0: "(d′) engine + verified state, uncalibrated",
  d: "(d) Personify: engine + state + pooled prior + per-user calibration",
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

/** left minus right, paired by reviewer. Negative = left better. */
export interface PairedVs {
  brier: Paired;
  ece: Paired;
  leftBetterBrier: number;
  rightBetterBrier: number;
}

export type PairKey = "d-a" | "d-e" | "d-f" | "g-f" | "g0-f" | "g-g0" | "d-g";
export const PAIRS: { key: PairKey; left: PredictorKey; right: PredictorKey; title: string }[] = [
  { key: "d-f", left: "d", right: "f", title: "(d) vs (f) pooled-only calibration" },
  { key: "g-f", left: "g", right: "f", title: "(g) hierarchical logistic vs (f) pooled-only calibration" },
  { key: "g0-f", left: "g0", right: "f", title: "(g0) pooled logistic map vs (f) pooled isotonic map: which pooled map is better" },
  { key: "g-g0", left: "g", right: "g0", title: "(g) vs (g0): the per-reviewer intercept alone" },
  { key: "d-g", left: "d", right: "g", title: "(d) vs (g) hierarchical logistic" },
  { key: "d-e", left: "d", right: "e", title: "(d) vs (e) reviewer's own approve rate" },
  { key: "d-a", left: "d", right: "a", title: "(d) vs (a) raw frontier LLM" },
];

export interface LevelReport {
  n: number;
  reviewers: number;
  /** Mean share of test points labelled approved: what always-approve scores as accuracy. */
  approveRate: number;
  predictors: Record<PredictorKey, Agg>;
  vs: Record<PairKey, PairedVs>;
}

/**
 * Balanced panel: reviewers who have *every* level in `levels`, so the same people are compared across n.
 * `slope` is the per-reviewer least-squares slope of Δ Brier (left − right) on log2(n) over levels ≥ 10,
 * averaged over reviewers with a bootstrap CI. A negative slope means (d)'s advantage grows with n.
 */
export interface PanelReport {
  vs: PairKey;
  levels: number[];
  reviewers: number;
  byLevel: { n: number; brier: Paired }[];
  slope: Paired;
}

export type GateStatus = "pass" | "fail" | "inconclusive" | "underpowered";
export interface GateLevel {
  n: number;
  status: GateStatus;
  reviewers: number;
  detail: string;
}
export interface Gate {
  name: string;
  verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
  question: string;
  rule: string;
  levels: GateLevel[];
  /** extra clauses beyond the per-level checks (e.g. "gap widens") */
  clauses: string[];
  summary: string;
}

export interface Report {
  generatedAt: string;
  /** Set on interim reports; shown as a banner. */
  interim?: string;
  config: RunConfig & { maxCostUsd: number };
  collected: {
    reviewersEligible: number;
    reviewersEvaluated: number;
    reviewsTotal: number;
    /** Reviewers meeting each bar over the data used: (a) ≥230 & ≥10, (b) ≥100 & ≥10, (c) ≥50 & ≥5 (reviews & not_approved). */
    bars: { a: number; b: number; c: number };
    /** First N unique PRs used per repo file (a pinned snapshot), or null for everything cached. */
    loadCap: number | null;
    /** Short hash of the per-repo PR numbers used, to tell snapshots apart. */
    snapshot?: string;
  };
  spendUsd: number;
  llmCalls: { fresh: number; cached: number };
  truncated: boolean;
  truncatedExtendedOnly: boolean;
  /** extendedFirst: the n=100/200 panel is complete; only primary-only reviewers were cut. */
  truncatedPrimaryTail: boolean;
  truncatedReason?: string;
  /** Primary checkpoints: every eligible reviewer with enough history. */
  levels: LevelReport[];
  /** Extended checkpoints: the bar-(a) subset only. */
  extendedLevels: LevelReport[];
  panels: PanelReport[];
  /** Verdict 1: calibrated beats raw — (d) vs (a), the spec gate. */
  gate: Gate;
  /** Verdict 2: personal beats pooled — (d) vs (f), and does the gap widen with n. The pre-specified one. */
  gatePersonal: Gate;
  /** Verdict 2 for (g) vs (f). (g) was added after (d)'s result was known, so this one is exploratory. Not rendered in the markdown. */
  gatePersonalG: Gate;
  /** Verdict 3: does the per-reviewer intercept itself help, (g) vs (g0). Exploratory (the control was added after the fact). */
  gateIntercept: Gate;
  perReviewer: ReviewerResult[];
  notes: string[];
}

export const GATE_LEVELS = [25, 50];
export const GATE_MIN_REVIEWERS = 50;
export const PERSONAL_LEVELS = [50, 100, 200];
export const PERSONAL_MIN_REVIEWERS = 25;

const aggOf = (ms: Metrics[]): Agg => ({
  accuracy: mean(ms.map((m) => m.accuracy)),
  brier: mean(ms.map((m) => m.brier)),
  ece: mean(ms.map((m) => m.ece)),
  costPerDecision: mean(ms.map((m) => m.costPerDecision)),
  latencyMs: mean(ms.map((m) => m.latencyMs)),
  parseFailures: ms.reduce((s, m) => s + m.parseFailures, 0),
});

const paired = (diffs: number[]): Paired => ({ mean: mean(diffs), ...bootstrapMeanCI(diffs) });

function pairedVs(rows: ReviewerResult[], n: number, left: PredictorKey, right: PredictorKey): PairedVs {
  const bd = rows.map((r) => r.levels[n]![left].brier - r.levels[n]![right].brier);
  const ed = rows.map((r) => r.levels[n]![left].ece - r.levels[n]![right].ece);
  return {
    brier: paired(bd),
    ece: paired(ed),
    leftBetterBrier: bd.filter((x) => x < 0).length,
    rightBetterBrier: bd.filter((x) => x > 0).length,
  };
}

export interface AggregateOptions {
  /** Predictors to aggregate (default all). Out-of-sample runs don't compute every predictor. */
  predictors?: PredictorKey[];
  /** Pairs to compute (default all). */
  pairs?: PairKey[];
}

export function aggregate(results: ReviewerResult[], levels: number[], opts: AggregateOptions = {}): LevelReport[] {
  const preds = opts.predictors ?? PREDICTOR_ORDER;
  const pairs = PAIRS.filter((q) => !opts.pairs || opts.pairs.includes(q.key));
  const out: LevelReport[] = [];
  for (const n of levels) {
    const rows = results.filter((r) => r.levels[n]);
    if (rows.length === 0) continue;
    const at = (r: ReviewerResult) => r.levels[n]!;
    out.push({
      n,
      reviewers: rows.length,
      approveRate: mean(rows.map((r) => r.testApprovalRate)),
      predictors: Object.fromEntries(preds.map((k) => [k, aggOf(rows.map((r) => at(r)[k]))])) as Record<PredictorKey, Agg>,
      vs: Object.fromEntries(pairs.map((q) => [q.key, pairedVs(rows, n, q.left, q.right)])) as Record<PairKey, PairedVs>,
    });
  }
  return out;
}

function olsSlope(xs: number[], ys: number[]): number {
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

/** Panels of reviewers present at every level of the chain, for (d) vs (f), (g) vs (f) and (d) vs (a). */
export function panels(results: ReviewerResult[], levelChains: number[][], minReviewers = 10, pairKeys: PairKey[] = ["d-f", "g-f", "g-g0", "d-a"]): PanelReport[] {
  const out: PanelReport[] = [];
  for (const vs of pairKeys) {
    const { left, right } = PAIRS.find((q) => q.key === vs)!;
    for (const chain of levelChains) {
      const rows = results.filter((r) => chain.every((n) => r.levels[n]));
      if (rows.length < minReviewers) continue;
      const delta = (r: ReviewerResult, n: number) => r.levels[n]![left].brier - r.levels[n]![right].brier;
      const trend = chain.filter((n) => n >= 10);
      const slopes = rows.map((r) => olsSlope(trend.map((n) => Math.log2(n)), trend.map((n) => delta(r, n))));
      out.push({
        vs,
        levels: chain,
        reviewers: rows.length,
        byLevel: chain.map((n) => ({ n, brier: paired(rows.map((r) => delta(r, n))) })),
        slope: paired(slopes),
      });
    }
  }
  return out;
}

// ── Verdicts ────────────────────────────────────────────────────────

const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "–");

/**
 * Verdict 1, "calibrated beats raw" (the original spec gate): (d) vs (a) on Brier, the primary metric
 * (a proper scoring rule). At n ∈ {25, 50}: mean ΔBrier(d − a) < 0 with 95% bootstrap CI upper bound < 0, and ≥ 50
 * reviewers. Any level with mean ΔBrier ≥ 0 → FAIL; all passing → PASS; else INCONCLUSIVE. ΔECE is shown, not gated.
 */
export function gateCalibratedBeatsRaw(levels: LevelReport[], opts = { gateLevels: GATE_LEVELS, minReviewers: GATE_MIN_REVIEWERS }): Gate {
  const question = "Calibrated beats raw: does Personify (d) beat the frontier LLM given the same history (a)?";
  const rule = `At n ∈ {${opts.gateLevels.join(", ")}}: mean ΔBrier(d − a) < 0 with 95% bootstrap CI upper bound < 0; ≥ ${opts.minReviewers} reviewers per level. ΔECE is reported but not gated. Any level with mean ΔBrier ≥ 0 → FAIL; all passing → PASS; else INCONCLUSIVE.`;
  const gl: GateLevel[] = [];
  for (const n of opts.gateLevels) {
    const l = levels.find((x) => x.n === n);
    if (!l) {
      gl.push({ n, status: "underpowered", reviewers: 0, detail: "no reviewers reached this level" });
      continue;
    }
    const v = l.vs["d-a"];
    const detail = `ΔBrier ${f4(v.brier.mean)} [${f4(v.brier.lo)}, ${f4(v.brier.hi)}], ΔECE ${f4(v.ece.mean)} [${f4(v.ece.lo)}, ${f4(v.ece.hi)}], (d) better on Brier for ${v.leftBetterBrier}/${l.reviewers}`;
    const status: GateStatus =
      v.brier.mean >= 0 ? "fail" : l.reviewers < opts.minReviewers ? "underpowered" : v.brier.hi < 0 ? "pass" : "inconclusive";
    gl.push({ n, status, reviewers: l.reviewers, detail });
  }
  return finish("Calibrated beats raw", question, rule, gl, []);
}

/**
 * Verdict 2, "personal beats pooled" — the claim that matters: does per-user learning add anything over
 * pooled calibration alone? `pair` selects the personal model: "d-f" (Personify, the pre-specified one) or
 * "g-f" (hierarchical logistic, added after the (d) result was known, so exploratory).
 *   beats : at each level n ∈ {50, 100, 200} with ≥ 25 reviewers, mean ΔBrier(model − f) < 0 with 95% CI upper bound < 0
 *   widens: on the largest balanced panel (same reviewers at every level) with ≥ 25 reviewers, the mean per-reviewer
 *           slope of ΔBrier on log2(n) is < 0 with CI upper bound < 0
 * PASS = beats at every evaluated level AND widens. FAIL = no evaluated level shows the model better than (f)
 * (every CI includes 0 or favours (f)): the value is in calibration, not personal learning.
 * Anything in between → INCONCLUSIVE, with the clause that failed named.
 */
export function gatePersonalBeatsPooled(
  all: LevelReport[],
  pans: PanelReport[],
  opts: { levels: number[]; minReviewers: number; pair: "d-f" | "g-f" | "g-g0"; confirmatory?: boolean } = { levels: PERSONAL_LEVELS, minReviewers: PERSONAL_MIN_REVIEWERS, pair: "d-f" },
): Gate {
  const pair = opts.pair ?? "d-f";
  const model = pair === "d-f" ? "d" : "g";
  const base = pair === "g-g0" ? "g0" : "f";
  const tag = opts.confirmatory ? "confirmatory" : "exploratory";
  const name =
    pair === "d-f" ? "Personal beats pooled" : pair === "g-f" ? `Personal beats pooled, with (g) (${tag})` : `Personal intercept beats pooled logistic, (g) vs (g0) (${tag})`;
  const question =
    pair === "d-f"
      ? "Personal beats pooled: does per-user learning (d) beat pooled-only calibration (f), and does the gap widen with n?"
      : pair === "g-f"
        ? `Personal beats pooled, with (g): does the hierarchical logistic (g) beat pooled-only calibration (f), and does the gap widen with n? ${opts.confirmatory ? "(g)'s design was frozen before this test." : "(g was added after (d)'s result was known: exploratory.)"}`
        : "Does the per-reviewer intercept itself help: (g) vs (g0), the same logistic map with the intercept forced to 0, and does the gap widen with n?";
  const rule = `Beats: at each n ∈ {${opts.levels.join(", ")}} with ≥ ${opts.minReviewers} reviewers, mean ΔBrier(${model} − ${base}) < 0 with 95% CI upper bound < 0. Widens: on the largest balanced panel with ≥ ${opts.minReviewers} reviewers, the mean per-reviewer slope of ΔBrier on log2(n) (levels ≥ 10) is < 0 with CI upper bound < 0. PASS = both; FAIL = no evaluated level shows (${model}) better than (${base}); else INCONCLUSIVE.`;
  const gl: GateLevel[] = [];
  for (const n of opts.levels) {
    const l = all.find((x) => x.n === n);
    if (!l || l.reviewers < opts.minReviewers) {
      gl.push({ n, status: "underpowered", reviewers: l?.reviewers ?? 0, detail: l ? `only ${l.reviewers} reviewers` : "no reviewers reached this level" });
      continue;
    }
    const v = l.vs[pair];
    const detail = `ΔBrier ${f4(v.brier.mean)} [${f4(v.brier.lo)}, ${f4(v.brier.hi)}], ΔECE ${f4(v.ece.mean)} [${f4(v.ece.lo)}, ${f4(v.ece.hi)}], (${model}) better on Brier for ${v.leftBetterBrier}/${l.reviewers}`;
    gl.push({ n, status: v.brier.hi < 0 ? "pass" : v.brier.lo > 0 ? "fail" : "inconclusive", reviewers: l.reviewers, detail });
  }
  const clauses: string[] = [];
  const panel = pans.filter((p) => p.vs === pair && p.reviewers >= opts.minReviewers).sort((a, b) => b.levels.length - a.levels.length)[0];
  let widens: boolean | null = null;
  if (panel) {
    widens = panel.slope.hi < 0;
    clauses.push(
      `widens: ${widens ? "yes" : "not shown"} — balanced panel of ${panel.reviewers} reviewers over n = ${panel.levels.join("/")}: ΔBrier(${model} − ${base}) by n ${panel.byLevel.map((b) => `${b.n}: ${f4(b.brier.mean)}`).join(", ")}; slope per doubling of n ${f4(panel.slope.mean)} [${f4(panel.slope.lo)}, ${f4(panel.slope.hi)}]`,
    );
  } else clauses.push("widens: no balanced panel with enough reviewers");
  const evaluated = gl.filter((g) => g.status !== "underpowered");
  const beatsAll = evaluated.length > 0 && evaluated.every((g) => g.status === "pass");
  const anyBetter = evaluated.some((g) => g.status === "pass");
  const verdict: Gate["verdict"] = beatsAll && widens === true ? "PASS" : !anyBetter && evaluated.length > 0 && widens !== true ? "FAIL" : "INCONCLUSIVE";
  const why = verdict === "INCONCLUSIVE" ? ` (${beatsAll ? "beats pooled but the gap is not shown to widen" : anyBetter ? "beats pooled at some levels only" : "underpowered"})` : "";
  return finish(name, question, rule, gl, clauses, verdict, why);
}

function finish(name: string, question: string, rule: string, gl: GateLevel[], clauses: string[], forced?: Gate["verdict"], why = ""): Gate {
  const anyFail = gl.some((g) => g.status === "fail");
  const allPass = gl.length > 0 && gl.every((g) => g.status === "pass");
  const verdict = forced ?? (anyFail ? "FAIL" : allPass ? "PASS" : "INCONCLUSIVE");
  const parts = gl.map((g) => `n=${g.n}: ${g.status} (${g.reviewers} reviewers)`).join("; ");
  return { name, verdict, question, rule, levels: gl, clauses, summary: `${verdict}${why} — ${parts}` };
}

// ── Rendering ───────────────────────────────────────────────────────

const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "–");
const usd = (x: number) => (x === 0 ? "$0" : `$${x < 0.01 ? x.toFixed(5) : x.toFixed(4)}`);
const ci = (p: Paired) => `${f(p.mean, 4)} [${f(p.lo, 4)}, ${f(p.hi, 4)}]`;

function levelTable(L: string[], levels: LevelReport[]): void {
  L.push("| n past | reviewers | approve rate | predictor | Brier (primary) | ECE | cost / decision | latency ms | accuracy (secondary) |", "|---:|---:|---:|---|---:|---:|---:|---:|---:|");
  for (const l of levels) {
    PREDICTOR_ORDER.forEach((k, i) => {
      const a = l.predictors[k];
      L.push(`| ${i === 0 ? l.n : ""} | ${i === 0 ? l.reviewers : ""} | ${i === 0 ? f(l.approveRate, 2) : ""} | ${PREDICTOR_LABEL[k]} | ${f(a.brier)} | ${f(a.ece)} | ${usd(a.costPerDecision)} | ${f(a.latencyMs, 0)} | ${f(a.accuracy)} |`);
    });
  }
}

function pairedTable(L: string[], levels: LevelReport[], vs: PairKey): void {
  L.push("| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |", "|---:|---:|---|---|---:|");
  for (const l of levels) {
    const v = l.vs[vs];
    L.push(`| ${l.n} | ${l.reviewers} | ${ci(v.brier)} | ${ci(v.ece)} | ${v.leftBetterBrier} / ${v.rightBetterBrier} |`);
  }
}

function gateBlock(L: string[], g: Gate): void {
  L.push(`## Verdict: ${g.name} — **${g.verdict}**`, "", `*${g.question}*`, "", g.summary, "");
  for (const x of g.levels) L.push(`- n=${x.n}: **${x.status}** — ${x.detail}`);
  for (const c of g.clauses) L.push(`- ${c}`);
  L.push("", `Rule: ${g.rule}`, "");
}

export function renderMarkdown(r: Report): string {
  const L: string[] = [];
  L.push("# Personify — GitHub PR review benchmark", "");
  if (r.interim) L.push(`> **INTERIM REPORT.** ${r.interim}`, "");
  const c = r.collected;
  L.push(`Generated ${r.generatedAt}. Model: \`${r.config.model}\` for (a), (d) and (f). Data: ${c.loadCap ? `first ${c.loadCap} PRs per repo (pinned snapshot${c.snapshot ? ` ${c.snapshot}` : ""})` : "everything cached"}. Reviewers evaluated: ${c.reviewersEvaluated} of ${c.reviewersEligible} eligible (bars over this data: (a) ≥230 reviews & ≥10 not-approved: ${c.bars.a}; (b) ≥100 & ≥10: ${c.bars.b}; (c) ≥50 & ≥5: ${c.bars.c}). Spend: ${usd(r.spendUsd)} of ${usd(r.config.maxCostUsd)} (${r.llmCalls.fresh} fresh calls, ${r.llmCalls.cached} cached).`, "");
  if (r.truncated) {
    L.push(r.truncatedPrimaryTail
      ? `> **Truncated:** ${r.truncatedReason ?? "budget exhausted"}. Every bar-(a) reviewer completed all levels including n=100/200; the cut fell on primary-only reviewers, so the primary table has fewer reviewers than eligible.`
      : r.truncatedExtendedOnly
      ? `> **Truncated:** ${r.truncatedReason ?? "budget exhausted"}. All primary checkpoints completed; the extended (n ≥ 100) checkpoints are partial.`
      : `> **Truncated:** ${r.truncatedReason ?? "budget exhausted"}. Only reviewers whose primary checkpoints completed are included.`, "");
  }
  gateBlock(L, r.gate);
  gateBlock(L, r.gatePersonal);
  gateBlock(L, r.gateIntercept);

  L.push("## Learning curves", "", "The primary metric is per-user **Brier** (a proper scoring rule; lower is better), computed per reviewer on the test window and then averaged. ECE (10 equal-width bins) is secondary: a constant predictor can score a low ECE without knowing anything about the next review. Accuracy is secondary too: with mostly approvals, always-approve already scores high accuracy.", "");
  levelTable(L, r.levels);
  for (const q of PAIRS) {
    L.push("", `## ${q.title}, paired by reviewer`, "", "Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.", "");
    pairedTable(L, r.levels, q.key);
  }

  if (r.extendedLevels.length > 0) {
    L.push("", "## Extended checkpoints (bar-(a) reviewers only)", "", "n = 100 and n = 200 run only for reviewers meeting bar (a), a smaller and higher-volume reviewer set than the primary table, so don't read these rows as a continuation of the same curve; use the balanced panels below for that.", "");
    levelTable(L, r.extendedLevels);
    for (const q of PAIRS) {
      L.push("", `### ${q.title}, bar-(a) reviewers`, "");
      pairedTable(L, r.extendedLevels, q.key);
    }
  }
  if (r.panels.length > 0) {
    L.push("", "## Does the gap widen with n? Balanced panels", "", "Each panel holds the *same* reviewers at every level, so differences across n are not an artefact of who reaches which n. ΔBrier is left minus right (negative = the left predictor is better). The slope is per doubling of n over levels ≥ 10; a negative slope means the advantage grows.", "");
    L.push("| pair (left−right) | levels | reviewers | ΔBrier by n (mean) | slope per doubling [95% CI] |", "|---|---|---:|---|---|");
    for (const p of r.panels) {
      L.push(`| ${p.vs} | ${p.levels.join("/")} | ${p.reviewers} | ${p.byLevel.map((b) => `${b.n}: ${f(b.brier.mean, 4)}`).join(", ")} | ${ci(p.slope)} |`);
    }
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
