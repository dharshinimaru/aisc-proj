import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estimateFreshCost, runGithubBench } from "../../src/bench/github/bench.js";
import { loadEvents, reviewerHistories } from "../../src/bench/github/dataset.js";
import { DEFAULT_CONFIG } from "../../src/bench/github/runner.js";
import { aggregate, gateCalibratedBeatsRaw, gatePersonalBeatsPooled, panels, renderMarkdown } from "../../src/bench/github/report.js";
import type { Metrics, ReviewerResult } from "../../src/bench/github/runner.js";
import type { PrRecord } from "../../src/bench/github/types.js";
import { mockLlm } from "./helpers.js";

const m = (brier: number, ece = 0.1): Metrics => ({ n: 30, accuracy: 0.7, brier, ece, costPerDecision: 0.001, latencyMs: 100, parseFailures: 0 });

/**
 * Reviewers with the given levels. Brier of (a) and (f) is base; (d) = base + gap(n) + a tiny per-reviewer jitter
 * (constant across n, so it spreads the CI without touching slopes). ECE is irrelevant to the gates.
 */
function panelResults(count: number, levels: number[], gap: (n: number) => number, { aGap = (n: number) => gap(n), gGap = (_n: number) => 0 } = {}): ReviewerResult[] {
  return Array.from({ length: count }, (_, i) => {
    const jitter = ((i % 5) - 2) * 0.001;
    const lv: ReviewerResult["levels"] = {};
    for (const n of levels) {
      const base = 0.15;
      lv[n] = { z: m(0.3), c: m(0.14), e: m(0.14), a: m(base - aGap(n) + gap(n) * 0), f: m(base), g0: m(base), g: m(base + gGap(n) + jitter), d0: m(base), d: m(base + gap(n) + jitter) };
    }
    return { reviewer: `r${i}`, testSize: 25, testApprovalRate: 0.8, levels: lv };
  });
}

describe("verdict 1: calibrated beats raw ((d) vs (a), Brier primary)", () => {
  const lv = (r: ReviewerResult[], levels = [25, 50]) => aggregate(r, levels);
  // here (a) = base, so gap is d − a
  const mk = (count: number, gap: number) => panelResults(count, [25, 50], () => gap, { aGap: () => 0 });

  it("PASS when (d) has clearly lower Brier than (a) at both gate levels with ≥50 reviewers", () => {
    expect(gateCalibratedBeatsRaw(lv(mk(60, -0.02))).verdict).toBe("PASS");
  });
  it("FAIL when (d) is not better on Brier", () => {
    expect(gateCalibratedBeatsRaw(lv(mk(60, 0.01))).verdict).toBe("FAIL");
  });
  it("does not gate on ECE: a worse ECE with a clearly better Brier still passes", () => {
    const r = mk(60, -0.02).map((x) => ({ ...x, levels: Object.fromEntries(Object.entries(x.levels).map(([n, l]) => [n, { ...l, d: { ...l.d, ece: 0.5 } }])) }));
    const g = gateCalibratedBeatsRaw(lv(r));
    expect(g.verdict).toBe("PASS");
    expect(g.levels[0]!.detail).toContain("ΔECE");
  });
  it("INCONCLUSIVE when underpowered (<50 reviewers) even if (d) looks better", () => {
    const g = gateCalibratedBeatsRaw(lv(mk(10, -0.02)));
    expect(g.verdict).toBe("INCONCLUSIVE");
    expect(g.levels.every((l) => l.status === "underpowered")).toBe(true);
  });
  it("INCONCLUSIVE when a gate level has no reviewers, and with no data at all", () => {
    expect(gateCalibratedBeatsRaw(lv(panelResults(60, [25], () => -0.02, { aGap: () => 0 }))).verdict).toBe("INCONCLUSIVE");
    expect(gateCalibratedBeatsRaw([]).verdict).toBe("INCONCLUSIVE");
  });
  it("INCONCLUSIVE when the CI straddles zero", () => {
    const noisy = Array.from({ length: 60 }, (_, i) => {
      const d = i % 2 ? 0.16 : 0.138; // mean slightly < 0 vs base .15, wide spread
      return { reviewer: `r${i}`, testSize: 25, testApprovalRate: 0.8, levels: { 25: { z: m(0.3), c: m(0.14), e: m(0.14), a: m(0.15), f: m(0.15), g0: m(0.15), g: m(0.15), d0: m(0.15), d: m(d) } } };
    });
    expect(gateCalibratedBeatsRaw(aggregate(noisy, [25]), { gateLevels: [25], minReviewers: 50 }).verdict).toBe("INCONCLUSIVE");
  });
});

describe("verdict 2: personal beats pooled ((d) vs (f), and does the gap widen)", () => {
  const LEVELS = [10, 25, 50, 100, 200];
  const run = (gap: (n: number) => number, count = 30) => {
    const r = panelResults(count, LEVELS, gap, { aGap: () => 0 });
    const lv = aggregate(r, LEVELS);
    return { r, g: gatePersonalBeatsPooled(lv, panels(r, [[10, 25, 50], LEVELS])), panels: panels(r, [[10, 25, 50], LEVELS]) };
  };

  it("PASS when (d) beats (f) at 50/100/200 and the gap widens with n", () => {
    const { g, panels: p } = run((n) => -0.004 * Math.log2(n));
    expect(g.verdict).toBe("PASS");
    const big = p.find((x) => x.vs === "d-f" && x.levels.length === 5)!;
    expect(big.reviewers).toBe(30);
    expect(big.slope.mean).toBeCloseTo(-0.004, 6);
    expect(big.byLevel.map((b) => b.n)).toEqual(LEVELS);
  });
  it("INCONCLUSIVE when (d) beats (f) everywhere but the gap is flat", () => {
    const { g } = run(() => -0.02);
    expect(g.verdict).toBe("INCONCLUSIVE");
    expect(g.summary).toContain("not shown to widen");
    expect(g.clauses[0]).toContain("widens: not shown");
  });
  it("FAIL when (d) ≈ (f): the value is in calibration, not personal learning", () => {
    const { g } = run(() => 0);
    expect(g.verdict).toBe("FAIL");
  });
  it("is INCONCLUSIVE (underpowered) with too few reviewers at the evaluated levels", () => {
    const { g } = run((n) => -0.004 * Math.log2(n), 10);
    expect(g.verdict).toBe("INCONCLUSIVE");
    expect(g.levels.every((l) => l.status === "underpowered")).toBe(true);
  });
  it("judges (g) against (f) separately: the (d) verdict can fail while (g) passes, and (g)'s is labelled exploratory", () => {
    const r = panelResults(30, LEVELS, () => 0, { aGap: () => 0, gGap: (n) => -0.004 * Math.log2(n) });
    const lv = aggregate(r, LEVELS);
    const pans = panels(r, [[10, 25, 50], LEVELS]);
    const d = gatePersonalBeatsPooled(lv, pans);
    const g = gatePersonalBeatsPooled(lv, pans, { levels: [50, 100, 200], minReviewers: 25, pair: "g-f" });
    expect(d.verdict).toBe("FAIL");
    expect(g.verdict).toBe("PASS");
    expect(g.name).toContain("exploratory");
    expect(g.question).toContain("added after (d)'s result was known");
    expect(lv.find((l) => l.n === 50)!.vs["g-f"].brier.mean).toBeCloseTo(-0.004 * Math.log2(50), 6);
    expect(lv.find((l) => l.n === 50)!.vs["d-g"].brier.mean).toBeGreaterThan(0);
  });

  it("panels only include reviewers present at every level (balanced), not everyone", () => {
    const some = panelResults(20, [10, 25, 50], () => -0.01);
    const fewer = panelResults(12, [10, 25, 50, 100], () => -0.01).map((r, i) => ({ ...r, reviewer: `x${i}` }));
    const p = panels([...some, ...fewer], [[10, 25, 50], [10, 25, 50, 100]]);
    const f = p.filter((x) => x.vs === "d-f");
    expect(f.map((x) => [x.levels.length, x.reviewers])).toEqual([[3, 32], [4, 12]]);
  });
});

describe("report rendering and end-to-end run on fixture data", () => {
  function fixtureDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "bench-e2e-"));
    mkdirSync(join(dir, "prs"));
    const prs: PrRecord[] = [];
    for (let i = 0; i < 80; i++) {
      prs.push({
        repo: "o/r",
        number: i + 1,
        title: `PR ${i}`,
        summary: "s",
        additions: 10 + i,
        deletions: 1,
        changedFiles: 1 + (i % 7),
        authorAssociation: "MEMBER",
        labels: i % 4 === 0 ? ["risky"] : [],
        createdAt: `2026-02-${String(1 + Math.floor(i / 4)).padStart(2, "0")}T00:00:00Z`,
        reviews: ["ann", "ben", "cat"].map((who, w) => ({
          reviewer: who,
          // ann requests changes on "risky" PRs; the others mostly approve
          state: (who === "ann" && i % 4 === 0) || (w === 2 && i % 9 === 0) ? "CHANGES_REQUESTED" : "APPROVED",
          submittedAt: `2026-02-${String(1 + Math.floor(i / 4)).padStart(2, "0")}T0${w + 1}:00:00Z`,
        })),
      });
    }
    writeFileSync(join(dir, "prs", "o__r.jsonl"), prs.map((p) => JSON.stringify(p)).join("\n") + "\n");
    return dir;
  }

  it("writes report.json and report.md with the learning-curve table and a gate verdict", async () => {
    const dir = fixtureDir();
    const { llm } = mockLlm(() => '{"p_approve": 0.9}');
    const report = await runGithubBench({
      dir,
      llm,
      maxCostUsd: 10,
      minReviews: 60, minMinority: 0,
      config: { levels: [0, 10, 30], testSize: 10, contextCap: 40, concurrency: 4 },
      now: () => new Date("2026-11-08T00:00:00Z"),
    });
    expect(report.collected).toMatchObject({ reviewersEligible: 3, reviewersEvaluated: 3, reviewsTotal: 240 });
    expect(report.levels.map((l) => l.n)).toEqual([0, 10, 30]);
    expect(report.gate.verdict).toBe("INCONCLUSIVE"); // 3 reviewers, and no gate levels at 25/50
    expect(report.gatePersonal.verdict).toBe("INCONCLUSIVE");
    expect(report.gatePersonalG.verdict).toBe("INCONCLUSIVE");
    expect(report.gateIntercept.verdict).toBe("INCONCLUSIVE");
    expect(report.spendUsd).toBeGreaterThan(0);

    const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    expect(json.gate.verdict).toBe("INCONCLUSIVE");
    expect(json.gatePersonal.verdict).toBe("INCONCLUSIVE");
    expect(json.collected.snapshot).toMatch(/^[0-9a-f]{10}$/);
    expect(json.perReviewer).toHaveLength(3);
    const md = readFileSync(join(dir, "report.md"), "utf8");
    expect(md).toContain("## Verdict: Personal beats pooled — **INCONCLUSIVE**");
    expect(md).toContain("## Verdict: Calibrated beats raw — **INCONCLUSIVE**");
    
    expect(md).toContain("(d) Personify");
    expect(md).toContain("(z) always-approve (p = 1)");
    expect(md).toContain("| n past | reviewers | approve rate | predictor | Brier (primary) | ECE | cost / decision | latency ms | accuracy (secondary) |");
    expect(md).toContain("(e) reviewer's own approve rate");
    expect(md).toContain("(f) frontier LLM + pooled calibration only");
    expect(md).toContain("(g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept");
    expect(md).toContain("## (d) vs (f) pooled-only calibration, paired by reviewer");
    expect(md).toContain("## (g) hierarchical logistic vs (f) pooled-only calibration, paired by reviewer");
    expect(md).toContain("## (d) vs (e) reviewer's own approve rate, paired by reviewer");
    expect(md).toContain("## (g0) pooled logistic map vs (f) pooled isotonic map: which pooled map is better, paired by reviewer");
    expect(md).toContain("Personal intercept beats pooled logistic, (g) vs (g0) (exploratory)");
    expect(md).toContain("ECE (10 equal-width bins) is secondary");
    expect(md).toContain("Jev is not included");
    expect(md).toBe(renderMarkdown(report));

    // second run is served from the on-disk cache: zero fresh spend, same numbers
    const again = await runGithubBench({ dir, llm, maxCostUsd: 0, minReviews: 60, minMinority: 0, config: { levels: [0, 10, 30], testSize: 10, contextCap: 40, concurrency: 4 }, now: () => new Date("2026-11-08T00:00:00Z") });
    expect(again.spendUsd).toBe(0);
    expect(again.truncated).toBe(false);
    // everything but wall-clock calibration latency is reproducible
    const strip = (r: typeof report) => r.levels.map((l) => ({ n: l.n, eceDiff: l.eceDiff, brierDiff: l.brierDiff, ece: l.predictors.d.ece, brier: l.predictors.d.brier }));
    expect(strip(again)).toEqual(strip(report));
  });

  it("labels an interim report with a banner at the top", async () => {
    const dir = fixtureDir();
    const { llm } = mockLlm();
    const report = await runGithubBench({ dir, llm, maxCostUsd: 10, minReviews: 60, minMinority: 0, interim: "Extended checkpoints still running.", config: { levels: [0, 10], extended: [], testSize: 10, contextCap: 40, concurrency: 4 } });
    expect(report.interim).toBe("Extended checkpoints still running.");
    expect(readFileSync(join(dir, "report.md"), "utf8").split("\n").slice(0, 4).join("\n")).toContain("INTERIM REPORT");
    expect(report.extendedLevels).toEqual([]);
  });

  it("switches to extended-first when the cost estimate exceeds the budget, and not otherwise", async () => {
    const dir = fixtureDir();
    const { llm } = mockLlm();
    const cfg = { levels: [0, 10], extended: [{ n: 20, minReviews: 60, minMinority: 0 }], testSize: 10, contextCap: 40, concurrency: 2 };
    const logs: string[] = [];
    const tight = await runGithubBench({ dir, llm, maxCostUsd: 0.0001, minReviews: 60, minMinority: 0, config: cfg, log: (m) => logs.push(m) });
    expect(logs.some((m) => m.includes("exceeds the $0.0001 budget") && m.includes("extended-eligible reviewers first"))).toBe(true);
    expect(tight.config.extendedFirst).toBe(true);
    const roomy = await runGithubBench({ dir, llm, maxCostUsd: 100, minReviews: 60, minMinority: 0, config: cfg });
    expect(roomy.config.extendedFirst).toBe(false);
  });

  it("estimateFreshCost is cache-aware, matches the real run's calls, and never writes to the cache", async () => {
    const dir = fixtureDir();
    const { llm } = mockLlm();
    const cfg = { levels: [0, 10], extended: [], testSize: 10, contextCap: 40, concurrency: 2 };
    const events = loadEvents(dir);
    const histories = reviewerHistories(events, 60, 0);
    const cachePath = join(dir, "llm-cache.jsonl");
    const cold = await estimateFreshCost({ histories, allEvents: events, config: { ...DEFAULT_CONFIG, ...cfg }, cachePath });
    expect(cold.freshCalls).toBeGreaterThan(0);
    expect(() => readFileSync(cachePath, "utf8")).toThrow(); // the dry run created no cache file

    const real = await runGithubBench({ dir, llm, maxCostUsd: 100, minReviews: 60, minMinority: 0, config: cfg });
    expect(real.llmCalls.fresh).toBe(cold.freshCalls); // the estimate predicted exactly the calls the real run made
    const lines = readFileSync(cachePath, "utf8").trim().split("\n").length;

    const warm = await estimateFreshCost({ histories, allEvents: events, config: { ...DEFAULT_CONFIG, ...cfg }, cachePath });
    expect(warm.freshCalls).toBe(0);
    expect(warm.estimatedUsd).toBe(0);
    // a different context cap changes some prompts, so only those would be fresh
    const wider = await estimateFreshCost({ histories, allEvents: events, config: { ...DEFAULT_CONFIG, ...cfg, contextCap: 5 }, cachePath });
    expect(wider.freshCalls).toBeGreaterThan(0);
    expect(wider.freshCalls).toBeLessThan(cold.freshCalls);
    expect(readFileSync(cachePath, "utf8").trim().split("\n")).toHaveLength(lines);
  });

  it("reports a truncated run when the budget is exhausted", async () => {
    const dir = fixtureDir();
    const { llm } = mockLlm();
    const report = await runGithubBench({ dir, llm, maxCostUsd: 0.002, minReviews: 60, minMinority: 0, config: { levels: [0, 10], testSize: 10, contextCap: 40, concurrency: 2 } });
    expect(report.truncated).toBe(true);
    expect(renderMarkdown(report)).toContain("Truncated");
  });
});
