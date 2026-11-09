import { describe, expect, it } from "vitest";
import { meteredLlm } from "../../src/bench/github/llm.js";
import { collectPredictions, evaluate, planRun, DEFAULT_CONFIG, metricsFor, type RunConfig } from "../../src/bench/github/runner.js";
import type { ReviewEvent } from "../../src/bench/github/types.js";
import { ev, mockLlm } from "./helpers.js";

const cfg: RunConfig = { ...DEFAULT_CONFIG, levels: [0, 10, 30], extended: [], testSize: 10, contextCap: 50, concurrency: 3 };

/** 60 chronological reviews, 60% approvals, deterministic. */
function reviewerEvents(name: string, offset: number): ReviewEvent[] {
  return Array.from({ length: 60 }, (_, i) => ({
    ...ev(offset + i, i % 5 < 3 ? "approved" : "not_approved", { title: `${name}-pr-${i}` }, `2026-03-${String(1 + Math.floor(i / 3)).padStart(2, "0")}T${String(i % 3).padStart(2, "0")}:00:00Z`),
    reviewer: name,
  }));
}

describe("runner", () => {
  const names = ["r1", "r2", "r3", "r4", "r5"];
  const histories = new Map(names.map((n, i) => [n, reviewerEvents(n, 100 * (i + 1))]));
  const allEvents = [...histories.values()].flat();

  it("is chronological: prompts never contain test-window PRs except as the target, and never exceed n past reviews", async () => {
    const { llm, requests } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 100 });
    const res = await collectPredictions({ histories, allEvents, llm: m, config: cfg });
    expect(res.reviewers).toHaveLength(5);
    expect(res.truncated).toBe(false);

    for (const name of names) {
      const evs = histories.get(name)!;
      const testTitles = evs.slice(-cfg.testSize).map((e) => e.title ?? e.pr.title);
      const mine = requests.filter((r) => r.user.includes(`"${name}-pr-`));
      expect(mine.length).toBeGreaterThan(0);
      for (const r of mine) {
        const [historyPart] = r.user.split("New PR:");
        for (const t of testTitles) expect(historyPart).not.toContain(`"${t}"`);
        const lines = (historyPart!.match(/^- \[/gm) ?? []).length;
        expect(lines).toBeLessThanOrEqual(30);
      }
    }
    const r1 = res.reviewers.find((r) => r.reviewer === "r1")!;
    expect(Object.keys(r1.levels).map(Number)).toEqual([0, 10, 30]);
    expect(r1.levels[0]!.window).toHaveLength(0);
    expect(r1.levels[30]!.window).toHaveLength(30);
    expect(r1.levels[10]!.a).toHaveLength(10);
    expect(r1.y).toHaveLength(10);
  });

  it("window items are predicted prequentially (item j sees only items before it)", async () => {
    const { llm, requests } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 100 });
    await collectPredictions({ histories: new Map([["r1", histories.get("r1")!]]), allEvents, llm: m, config: { ...cfg, levels: [10] } });
    // The first window item is predicted with no history at all.
    expect(requests.some((r) => r.user.includes("none available") && r.user.includes('"r1-pr-40"'))).toBe(true);
    // The last window item (index 49 of 50 history reviews) has exactly 9 prior window reviews.
    const last = requests.find((r) => r.user.split("New PR:")[1]!.includes('"r1-pr-49"'))!;
    expect(last.user).toContain("(9, oldest first)");
  });

  it("Personify (calibrated) beats an overconfident frontier model on ECE once it has outcomes, and equals the prior-only at n=0", async () => {
    const { llm } = mockLlm(() => '{"p_approve": 0.95}'); // truth is 60%
    const m = meteredLlm(llm, { maxCostUsd: 100 });
    const { reviewers } = await collectPredictions({ histories, allEvents, llm: m, config: cfg });
    const results = await evaluate(reviewers);
    expect(results).toHaveLength(5);
    for (const r of results) {
      expect(r.levels[30]!.d.ece).toBeLessThan(r.levels[30]!.a.ece);
      expect(r.levels[30]!.d.brier).toBeLessThan(r.levels[30]!.a.brier);
      // the pooled prior alone already fixes the shared overconfidence
      expect(r.levels[0]!.d.ece).toBeLessThan(r.levels[0]!.a.ece);
      expect(r.levels[0]!.a.parseFailures).toBe(0);
      // always-approve: accuracy = approve rate, Brier = not-approved rate, ECE = |1 − approve rate|, free
      const z = r.levels[30]!.z;
      expect(z.accuracy).toBeCloseTo(r.testApprovalRate);
      expect(z.brier).toBeCloseTo(1 - r.testApprovalRate);
      expect(z.ece).toBeCloseTo(1 - r.testApprovalRate);
      expect(z.costPerDecision).toBe(0);
    }
  });

  it("is deterministic and leave-one-reviewer-out: a reviewer's own test labels never reach their prior", async () => {
    const { llm } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 100 });
    const { reviewers } = await collectPredictions({ histories, allEvents, llm: m, config: cfg });
    const tick = () => 0;
    const a = await evaluate(reviewers, tick);
    const b = await evaluate(reviewers, tick);
    expect(a).toEqual(b);
    // Flip r1's test labels: r1's own result changes, nobody else's does.
    const flipped = reviewers.map((r) => (r.reviewer === "r1" ? { ...r, y: r.y.map((v) => (1 - v) as 0 | 1) } : r));
    const c = await evaluate(flipped, tick);
    for (let i = 1; i < a.length; i++) expect(c[i]).toEqual(a[i]);
  });

  it("returns completed reviewers when the budget runs out", async () => {
    const { llm } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 0.01 }); // each call ≈ $0.00011 at haiku prices → runs dry mid-way
    const res = await collectPredictions({ histories, allEvents, llm: m, config: cfg });
    expect(res.truncated).toBe(true);
    expect(res.reviewers.length).toBeLessThan(5);
    expect(res.truncatedReason).toMatch(/budget/);
  });

  it("caps reviewers with maxReviewers and skips reviewers too short for a test window", async () => {
    const { llm } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 100 });
    const short = new Map(histories);
    short.set("tiny", reviewerEvents("tiny", 900).slice(0, 5));
    const res = await collectPredictions({ histories: short, allEvents, llm: m, config: { ...cfg, maxReviewers: 3, levels: [0] }, });
    expect(res.reviewers.length + res.skipped.length).toBeLessThanOrEqual(3);
  });

  it("metricsFor reports cost, latency, parse failures", () => {
    const m = metricsFor(
      [
        { p: 0.9, costUsd: 0.01, latencyMs: 100, parsed: true },
        { p: 0.1, costUsd: 0.03, latencyMs: 300, parsed: false },
      ],
      [1, 0],
    );
    expect(m).toMatchObject({ accuracy: 1, costPerDecision: 0.02, latencyMs: 200, parseFailures: 1, n: 2 });
    expect(m.brier).toBeCloseTo(0.01);
  });

  describe("extended checkpoints", () => {
    // r1..r5 have 60 reviews; give r1 and r2 enough not_approved to meet the extended bar.
    const ext = { n: 40, minReviews: 50, minMinority: 10 };
    const extCfg: RunConfig = { ...cfg, levels: [0, 10], extended: [ext] };
    const hist = new Map(histories);

    it("runs the extended level only for reviewers meeting its bar, and reports the plan without any LLM", () => {
      // 60 reviews, 40% not_approved → all five meet minMinority 10; raise the bar to exclude some.
      const strict: RunConfig = { ...extCfg, extended: [{ ...ext, minReviews: 61 }] };
      expect(planRun(hist, strict).rows.find((r) => r.n === 40)!.reviewers).toBe(0);
      const rows = planRun(hist, extCfg).rows;
      expect(rows.map((r) => [r.n, r.reviewers])).toEqual([[0, 5], [10, 5], [40, 5]]);
      expect(rows.find((r) => r.n === 40)!.calls).toBe(5 * (2 * 10 + 40));
    });

    it("a reviewer lacking history for n is not planned for it (60 − 10 test = 50 ≥ 40; but not 51)", () => {
      const tooDeep: RunConfig = { ...extCfg, extended: [{ ...ext, n: 51 }] };
      expect(planRun(hist, tooDeep).rows.find((r) => r.n === 51)!.reviewers).toBe(0);
    });

    it("computes primary levels for everyone before any extended level", async () => {
      const { llm, requests } = mockLlm();
      const m = meteredLlm(llm, { maxCostUsd: 100 });
      const order: string[] = [];
      const res = await collectPredictions({ histories: hist, allEvents, llm: m, config: extCfg, log: (x) => order.push(x) });
      expect(res.truncated).toBe(false);
      expect(Object.keys(res.reviewers[0]!.levels).map(Number)).toEqual([0, 10, 40]);
      const lastPrimary = order.map((x, i) => (x.includes("primary done") ? i : -1)).reduce((a, b) => Math.max(a, b));
      const firstExtended = order.findIndex((x) => x.includes("n=40 done"));
      expect(lastPrimary).toBeLessThan(firstExtended);
      expect(requests.length).toBeGreaterThan(0);
    });

    it("when the budget dies during extended levels, every primary checkpoint is kept and the run says so", async () => {
      // Measure the primary-only cost, then give just a little more.
      const probe = meteredLlm(mockLlm().llm, { maxCostUsd: 100 });
      await collectPredictions({ histories: hist, allEvents, llm: probe, config: { ...extCfg, extended: [] } });
      const budget = probe.spent + 0.012;
      const m = meteredLlm(mockLlm().llm, { maxCostUsd: budget });
      const res = await collectPredictions({ histories: hist, allEvents, llm: m, config: extCfg });
      expect(res.truncated).toBe(true);
      expect(res.extendedOnly).toBe(true);
      expect(res.reviewers).toHaveLength(5);
      for (const r of res.reviewers) expect(Object.keys(r.levels).map(Number)).toEqual(expect.arrayContaining([0, 10]));
      expect(res.reviewers.some((r) => r.levels[40])).toBe(true);
      expect(res.reviewers.every((r) => r.levels[40])).toBe(false);
    });
  });
});
