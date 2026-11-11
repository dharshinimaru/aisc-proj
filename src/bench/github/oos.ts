/**
 * Out-of-sample confirmation of (g) against (f).
 *
 * (g) was found in the discovery benchmark after (d)'s result was known, so it needs a confirmatory test on
 * reviewers it has never seen. Everything about (g)'s design is frozen:
 *   - the model (logit(p) = a·logit(p_LLM) + b + u_reviewer), its priors, the 0.01 clip and the fitting code
 *   - the pooled parts of both (g) and (f) — (a, b, τ²) and the pooled isotonic prior — are fit ONCE on the
 *     discovery benchmark's reviewers and then applied unchanged to the new reviewers (no refit on new data)
 *   - the only thing learned from a new reviewer is (g)'s intercept, from that reviewer's own past n outcomes
 * The new reviewers come from repos disjoint from the discovery scan, and any reviewer who appears anywhere in
 * the discovery snapshot is excluded. Same test window, checkpoints, bars and gate rule as the discovery run.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HierarchicalCalibrator, fitHierLogistic, logit, predictLogistic, reviewerIntercept, type LogisticGroup, type PooledLogistic } from "../../core/calibration/index.js";
import type { CalibrationKey } from "../../shared/decision.js";
import { loadEvents, reviewerHistories } from "./dataset.js";
import { BudgetExceededError, EST_CHARS_PER_TOKEN, meteredLlm, type BenchLlm } from "./llm.js";
import { BENCH_DOMAIN } from "./lessons.js";
import { RepoBaseRate, type Prediction } from "./predictors.js";
import { aggregate, gatePersonalBeatsPooled, panels, PERSONAL_LEVELS, PERSONAL_MIN_REVIEWERS, PREDICTOR_LABEL, type Gate, type LevelReport, type PanelReport, type PredictorKey } from "./report.js";
import { computeFrontierLevel, DEFAULT_CONFIG, metricsFor, type ExtendedLevel, type Metrics, type ReviewerResult, type RunConfig } from "./runner.js";
import type { ReviewEvent } from "./types.js";

export interface OosOptions {
  trainDir: string;
  trainLoadCap?: number;
  /** Which discovery reviewers train the frozen pooled fits (default: the benchmark population, bar (c)). */
  trainMinReviews?: number;
  trainMinMinority?: number;
  testDir: string;
  testLoadCap?: number;
  minReviews?: number;
  minMinority?: number;
  llm: BenchLlm;
  maxCostUsd: number;
  config?: Partial<RunConfig>;
  log?: (m: string) => void;
  now?: () => Date;
}

const key = (user: string): CalibrationKey => ({ user, domain: BENCH_DOMAIN, question_type: "noul" });
const NA: Metrics = { n: 0, accuracy: NaN, brier: NaN, ece: NaN, costPerDecision: 0, latencyMs: 0, parseFailures: 0 };
const OOS_PREDICTORS: PredictorKey[] = ["z", "c", "e", "a", "f", "g0", "g"];

export interface OosRaw {
  reviewer: string;
  y: (0 | 1)[];
  baseRate: Prediction[];
  levels: Record<number, { a: Prediction[]; window: { pa: number; y: 0 | 1 }[] }>;
}

export interface OosReport {
  generatedAt: string;
  config: RunConfig & { maxCostUsd: number };
  design: {
    frozenFit: { a: number; b: number; tau2: number; trainReviewers: number; trainObservations: number };
    trainSnapshot: string;
    testSnapshot: string;
    testRepos: string[];
    excludedForOverlap: number;
    selection: string;
  };
  reviewers: { eligible: number; evaluated: number; bars: { a: number; c: number } };
  spendUsd: number;
  llmCalls: { fresh: number; cached: number };
  truncated: boolean;
  truncatedReason?: string;
  levels: LevelReport[];
  panels: PanelReport[];
  /** (g) vs (f), the confirmatory test the discovery result asked for. */
  gate: Gate;
  /** (g) vs (g0): is the per-reviewer intercept itself doing anything, out of sample. */
  gateIntercept: Gate;
  perReviewer: ReviewerResult[];
  notes: string[];
}

const fingerprint = (events: ReviewEvent[]) =>
  createHash("sha256").update([...new Set(events.map((e) => `${e.pr.repo}#${e.pr.number}`))].sort().join("\n")).digest("hex").slice(0, 10);

/** Fit the frozen pooled parts on the discovery reviewers' windows (largest primary window each; all cached). */
export async function fitFrozen(args: {
  histories: Map<string, ReviewEvent[]>;
  llm: ReturnType<typeof meteredLlm>;
  config: RunConfig;
}): Promise<{ fitG: PooledLogistic; calF: HierarchicalCalibrator }> {
  const { config, llm } = args;
  const groups: LogisticGroup[] = [];
  const calF = new HierarchicalCalibrator();
  for (const [reviewer, events] of args.histories) {
    if (events.length < config.testSize + 1) continue;
    const hist = events.slice(0, events.length - config.testSize);
    const n = Math.max(...config.levels.filter((l) => l <= hist.length));
    const { window } = await computeFrontierLevel({ llm, model: config.model, contextCap: config.contextCap }, config.concurrency, reviewer, hist, [], n);
    groups.push({ x: window.map((w) => logit(w.pa)), y: window.map((w) => w.y) });
    for (const w of window) await calF.observe(key(reviewer), { type: "noul", p: w.pa }, w.y === 1);
  }
  await calF.refitPriors();
  return { fitG: fitHierLogistic(groups), calF };
}

export async function evaluateOos(raws: OosRaw[], frozen: { fitG: PooledLogistic; calF: HierarchicalCalibrator }): Promise<ReviewerResult[]> {
  {
    const out: ReviewerResult[] = [];
    for (const r of raws) {
      const levels: ReviewerResult["levels"] = {};
      for (const [nStr, lv] of Object.entries(r.levels)) {
        const n = Number(nStr);
        const k = key(`${r.reviewer}@${n}`); // never observed → the frozen pooled prior alone
        const pooled: Prediction[] = [];
        for (const raw of lv.a) pooled.push({ ...raw, p: ((await frozen.calF.calibrate(k, { type: "noul", p: raw.p })).answer as { value: number }).value });
        const u = reviewerIntercept(frozen.fitG, lv.window.map((w) => logit(w.pa)), lv.window.map((w) => w.y));
        const own = (lv.window.reduce((s, w) => s + w.y, 0) + 1) / (lv.window.length + 2);
        levels[n] = {
          z: metricsFor(r.y.map(() => ({ p: 1, costUsd: 0, latencyMs: 0, parsed: true })), r.y),
          c: metricsFor(r.baseRate, r.y),
          e: metricsFor(r.y.map(() => ({ p: own, costUsd: 0, latencyMs: 0, parsed: true })), r.y),
          a: metricsFor(lv.a, r.y),
          f: metricsFor(pooled, r.y),
          g0: metricsFor(lv.a.map((raw) => ({ ...raw, p: predictLogistic(frozen.fitG, 0, raw.p) })), r.y),
          g: metricsFor(lv.a.map((raw) => ({ ...raw, p: predictLogistic(frozen.fitG, u, raw.p) })), r.y),
          d0: NA,
          d: NA,
        };
      }
      out.push({ reviewer: r.reviewer, testSize: r.y.length, testApprovalRate: r.y.reduce<number>((s, v) => s + v, 0) / Math.max(1, r.y.length), levels });
    }
    return out;
  }
}

export interface OosPlan {
  trainReviewers: number;
  excludedForOverlap: number;
  eligible: number;
  /** reviewers per level */
  levels: { n: number; reviewers: number }[];
  trainEvents: ReviewEvent[];
  testEvents: ReviewEvent[];
  trainHistories: Map<string, ReviewEvent[]>;
  testHistories: Map<string, ReviewEvent[]>;
  extended: ExtendedLevel[];
  config: RunConfig;
}

export function planOos(opts: OosOptions): OosPlan {
  const config: RunConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const trainEvents = loadEvents(opts.trainDir, undefined, opts.trainLoadCap);
  const trainHistories = reviewerHistories(trainEvents, opts.trainMinReviews ?? 50, opts.trainMinMinority ?? 5);
  const seenInDiscovery = new Set(trainEvents.map((e) => e.reviewer));
  const testEvents = loadEvents(opts.testDir, undefined, opts.testLoadCap);
  const all = reviewerHistories(testEvents, opts.minReviews ?? 50, opts.minMinority ?? 5);
  const testHistories = new Map([...all].filter(([r]) => !seenInDiscovery.has(r)));
  const lv = (n: number) => [...testHistories.values()].filter((h) => h.length - config.testSize >= n);
  const levels = [
    ...config.levels.map((n) => ({ n, reviewers: lv(n).length })),
    ...config.extended.map((x) => ({
      n: x.n,
      reviewers: lv(x.n).filter((h) => h.length >= x.minReviews && h.filter((e) => e.label === "not_approved").length >= x.minMinority).length,
    })),
  ];
  return { trainReviewers: trainHistories.size, excludedForOverlap: all.size - testHistories.size, eligible: testHistories.size, levels, trainEvents, testEvents, trainHistories, testHistories, extended: config.extended, config };
}

/** Frontier scores for every eligible new reviewer at every checkpoint they reach. Shared by the real run and the dry run. */
async function collectOos(
  plan: OosPlan,
  llm: ReturnType<typeof meteredLlm>,
  log: (m: string) => void,
): Promise<{ raws: OosRaw[]; truncated: boolean; truncatedReason?: string }> {
  const { config } = plan;
  const opts2 = { llm, model: config.model, contextCap: config.contextCap };
  const baseRate = new RepoBaseRate(plan.testEvents);
  const raws: OosRaw[] = [];
  const eligibleFor = (events: ReviewEvent[], x: ExtendedLevel) =>
    events.length >= x.minReviews && events.filter((e) => e.label === "not_approved").length >= x.minMinority && events.length - config.testSize >= x.n;

  for (const [reviewer, events] of [...plan.testHistories].sort(([a], [b]) => a.localeCompare(b))) {
    const hist = events.slice(0, events.length - config.testSize);
    const test = events.slice(events.length - config.testSize);
    const raw: OosRaw = {
      reviewer,
      y: test.map((e) => (e.label === "approved" ? 1 : 0)),
      baseRate: test.map((e) => baseRate.predict(e.pr.repo, test[0]!.ts)),
      levels: {},
    };
    try {
      const ns = [...config.levels.filter((n) => n <= hist.length), ...config.extended.filter((x) => eligibleFor(events, x)).map((x) => x.n)];
      for (const n of ns) raw.levels[n] = await computeFrontierLevel(opts2, config.concurrency, reviewer, hist, test, n);
    } catch (e) {
      if (e instanceof BudgetExceededError) return { raws, truncated: true, truncatedReason: e.message };
      throw e;
    }
    raws.push(raw);
    log(`${reviewer}: done (${raws.length}/${plan.testHistories.size}) spent $${llm.spent.toFixed(3)}`);
  }
  return { raws, truncated: false };
}

/** Cache-aware dry run: reviewers per level and the fresh-call cost, with no API calls and no cache writes. */
export async function estimateOos(opts: OosOptions): Promise<{ plan: Omit<OosPlan, "trainEvents" | "testEvents" | "trainHistories" | "testHistories">; freshCalls: number; cachedCalls: number; estimatedUsd: number }> {
  const plan = planOos(opts);
  const estimator: BenchLlm = {
    async complete(req) {
      return { text: '{"p_approve": 0.5}', inputTokens: Math.ceil((req.system.length + req.user.length) / EST_CHARS_PER_TOKEN), outputTokens: 20, latencyMs: 0 };
    },
  };
  const llm = meteredLlm(estimator, { maxCostUsd: Number.POSITIVE_INFINITY, cachePath: join(opts.testDir, "llm-cache.jsonl"), persist: false });
  await collectOos(plan, llm, () => {});
  const { trainEvents: _a, testEvents: _b, trainHistories: _c, testHistories: _d, ...rest } = plan;
  return { plan: rest, freshCalls: llm.calls.fresh, cachedCalls: llm.calls.cached, estimatedUsd: llm.spent };
}

export async function runOutOfSample(opts: OosOptions): Promise<OosReport> {
  const log = opts.log ?? (() => {});
  const plan = planOos(opts);
  const { config } = plan;
  const trainLlm = meteredLlm(opts.llm, { maxCostUsd: 0, cachePath: join(opts.trainDir, "llm-cache.jsonl") }); // training windows must already be cached
  const testLlm = meteredLlm(opts.llm, { maxCostUsd: opts.maxCostUsd, cachePath: join(opts.testDir, "llm-cache.jsonl") });

  let frozen: Awaited<ReturnType<typeof fitFrozen>>;
  try {
    frozen = await fitFrozen({ histories: plan.trainHistories, llm: trainLlm, config });
  } catch (e) {
    if (e instanceof BudgetExceededError) throw new Error("the discovery benchmark's windows are not all in its response cache; the frozen fit must reuse them, not re-query");
    throw e;
  }
  log(`frozen fit on ${frozen.fitG.groups} discovery reviewers: a=${frozen.fitG.a.toFixed(3)} b=${frozen.fitG.b.toFixed(3)} tau2=${frozen.fitG.tau2.toFixed(3)}`);

  const { raws, truncated, truncatedReason } = await collectOos(plan, testLlm, log);

  const perReviewer = await evaluateOos(raws, frozen);
  const aggOpts = { predictors: OOS_PREDICTORS, pairs: ["g-f", "g-g0"] as ("g-f" | "g-g0")[] };
  const primary = aggregate(perReviewer, config.levels, aggOpts);
  const extended = aggregate(perReviewer, config.extended.map((x) => x.n), aggOpts);
  const chain: number[] = [];
  const chains: number[][] = [];
  for (const n of [...config.levels, ...config.extended.map((x) => x.n)].filter((n) => n >= 10).sort((a, b) => a - b)) {
    if (!chain.includes(n)) chain.push(n);
    if (chain.length >= 3) chains.push([...chain]);
  }
  const pans = panels(perReviewer, chains, 10, ["g-f", "g-g0"]);
  const all = [...primary, ...extended];
  const gateOpts = { levels: PERSONAL_LEVELS, minReviewers: PERSONAL_MIN_REVIEWERS, confirmatory: true };
  const report: OosReport = {
    generatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    config: { ...config, maxCostUsd: opts.maxCostUsd },
    design: {
      frozenFit: { a: frozen.fitG.a, b: frozen.fitG.b, tau2: frozen.fitG.tau2, trainReviewers: frozen.fitG.groups, trainObservations: frozen.fitG.n },
      trainSnapshot: fingerprint(plan.trainEvents),
      testSnapshot: fingerprint(plan.testEvents),
      testRepos: [...new Set(plan.testEvents.map((e) => e.pr.repo))].sort(),
      excludedForOverlap: plan.excludedForOverlap,
      selection: "The 20 repos ranked 37-56 by merged-PR count among active repos (the discovery scan used ranks 1-36); fixed before any result was seen.",
    },
    reviewers: {
      eligible: plan.eligible,
      evaluated: perReviewer.length,
      bars: {
        a: [...plan.testHistories.values()].filter((h) => h.length >= 230 && h.filter((e) => e.label === "not_approved").length >= 10).length,
        c: plan.testHistories.size,
      },
    },
    spendUsd: testLlm.spent,
    llmCalls: { ...testLlm.calls },
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
    levels: [...primary, ...extended],
    panels: pans,
    gate: gatePersonalBeatsPooled(all, pans, { ...gateOpts, pair: "g-f" }),
    gateIntercept: gatePersonalBeatsPooled(all, pans, { ...gateOpts, pair: "g-g0" }),
    perReviewer,
    notes: OOS_NOTES(config),
  };
  mkdirSync(opts.testDir, { recursive: true });
  writeFileSync(join(opts.testDir, "report-oos.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(opts.testDir, "report-oos.md"), renderOosMarkdown(report));
  return report;
}

const OOS_NOTES = (c: RunConfig): string[] => [
  "**What is frozen**: (g)'s model form, priors, 0.01 probability clip and fitting code are exactly the discovery run's. The pooled parts, (a, b, τ²) for (g) and the pooled isotonic prior for (f), are fit once on the discovery benchmark's reviewers (their largest primary window each, all served from the discovery response cache) and applied unchanged. Nothing from a new reviewer informs them. The only per-reviewer learning is (g)'s intercept from that reviewer's own past n outcomes.",
  "**Independence**: the new reviewers come from repos that were not in the discovery scan, and any login that appears anywhere in the discovery snapshot is excluded, so no reviewer overlaps the training population or its test windows.",
  `Same protocol as discovery: model \`${c.model}\`, last ${c.testSize} reviews per reviewer as the test window, checkpoints n = ${[...c.levels, ...c.extended.map((x) => x.n)].join("/")}, context cap ${c.contextCap}, bar (c) for primary levels and bar (a) for n = 100/200, same gate rule. Only the frontier-LLM scores are needed, so no engine+state prompts were run.`,
  "(f) here is the *frozen* pooled isotonic prior, not refit per reviewer-fold. Both (f) and (g) therefore use pooled maps trained on discovery data only, which makes (g) − (f) a clean out-of-sample comparison of 'logistic map + per-reviewer intercept' against 'isotonic map'.",
  "**(g0) is the control**: the same logistic with the intercept forced to 0. (g) − (f) mixes two differences (logistic vs isotonic pooled map, and the per-reviewer intercept); (g) − (g0) isolates the intercept, the personal part.",
  "Brier is primary; ECE secondary. A balanced panel holds the same reviewers at every level; the widening slope is per doubling of n over levels ≥ 10.",
  "Power: bar-(a) reviewers are scarce in any scan, so the n = 100/200 levels and the widening panel may have few reviewers; the verdicts mark levels with fewer than 25 reviewers underpowered rather than inferring from them.",
];

const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "–");
const ci = (p: { mean: number; lo: number; hi: number }) => `${f4(p.mean)} [${f4(p.lo)}, ${f4(p.hi)}]`;

export function renderOosMarkdown(r: OosReport): string {
  const L: string[] = ["# Personify — out-of-sample check of (g)", ""];
  L.push(`Generated ${r.generatedAt}. Model \`${r.config.model}\`. ${r.reviewers.evaluated} of ${r.reviewers.eligible} eligible new reviewers evaluated (${r.reviewers.bars.a} at bar (a)); ${r.design.excludedForOverlap} reviewers excluded for appearing in the discovery snapshot. Spend ${r.spendUsd.toFixed(2)} of $${r.config.maxCostUsd} (${r.llmCalls.fresh} fresh calls, ${r.llmCalls.cached} cached).`, "");
  if (r.truncated) L.push(`> **Truncated:** ${r.truncatedReason}. Reviewers after the cut are not included.`, "");
  L.push(`Discovery snapshot ${r.design.trainSnapshot}; test snapshot ${r.design.testSnapshot} over ${r.design.testRepos.length} new repos: ${r.design.testRepos.join(", ")}.`, "", `Selection rule: ${r.design.selection}`, "");
  L.push(`Frozen fit from ${r.design.frozenFit.trainReviewers} discovery reviewers (${r.design.frozenFit.trainObservations} outcomes): a = ${r.design.frozenFit.a.toFixed(3)}, b = ${r.design.frozenFit.b.toFixed(3)}, τ² = ${r.design.frozenFit.tau2.toFixed(3)}.`, "");
  for (const g of [r.gate, r.gateIntercept]) {
    L.push(`## Verdict: ${g.name} — **${g.verdict}**`, "", `*${g.question}*`, "", g.summary, "");
    for (const x of g.levels) L.push(`- n=${x.n}: **${x.status}** — ${x.detail}`);
    for (const c of g.clauses) L.push(`- ${c}`);
    L.push("", `Rule: ${g.rule}`, "");
  }
  L.push("## Learning curves (Brier primary)", "", "| n past | reviewers | predictor | Brier | ECE | accuracy (secondary) |", "|---:|---:|---|---:|---:|---:|");
  for (const l of r.levels) {
    OOS_PREDICTORS.forEach((k, i) => {
      const a = l.predictors[k];
      L.push(`| ${i === 0 ? l.n : ""} | ${i === 0 ? l.reviewers : ""} | ${PREDICTOR_LABEL[k]} | ${a.brier.toFixed(3)} | ${a.ece.toFixed(3)} | ${a.accuracy.toFixed(3)} |`);
    });
  }
  for (const [pair, title] of [["g-f", "(g) vs (f)"], ["g-g0", "(g) vs (g0): the intercept alone"]] as const) {
    L.push("", `## ${title}, paired by reviewer, every n`, "", "| n past | reviewers | ΔBrier (g−other) [95% CI] | ΔECE (g−other) [95% CI] | (g) better / other better on Brier |", "|---:|---:|---|---|---:|");
    for (const l of r.levels) {
      const v = l.vs[pair];
      L.push(`| ${l.n} | ${l.reviewers} | ${ci(v.brier)} | ${ci(v.ece)} | ${v.leftBetterBrier} / ${v.rightBetterBrier} |`);
    }
  }
  if (r.panels.length > 0) {
    L.push("", "## Does the gap widen with n? Balanced panels", "", "| pair | levels | reviewers | ΔBrier by n | slope per doubling [95% CI] |", "|---|---|---:|---|---|");
    for (const p of r.panels) L.push(`| ${p.vs} | ${p.levels.join("/")} | ${p.reviewers} | ${p.byLevel.map((b) => `${b.n}: ${f4(b.brier.mean)}`).join(", ")} | ${ci(p.slope)} |`);
  }
  L.push("", "## Notes", "");
  for (const n of r.notes) L.push(`- ${n}`);
  return L.join("\n") + "\n";
}
