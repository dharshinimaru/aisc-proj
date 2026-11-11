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

  describe("(e) own approve rate and (f) pooled-only calibration", () => {
    const collect = async () => {
      const { llm } = mockLlm(() => '{"p_approve": 0.95}');
      const m = meteredLlm(llm, { maxCostUsd: 100 });
      return (await collectPredictions({ histories, allEvents, llm: m, config: cfg })).reviewers;
    };
    const tick = () => 0;

    it("(e) is the reviewer's Laplace-smoothed approve rate over exactly the n past reviews (0.5 at n = 0)", async () => {
      const raws = await collect();
      const res = await evaluate(raws, tick);
      const r1 = raws.find((r) => r.reviewer === "r1")!;
      const past30 = r1.levels[30]!.window;
      const expected = (past30.reduce((s, w) => s + w.y, 0) + 1) / (past30.length + 2);
      const got = res.find((r) => r.reviewer === "r1")!.levels;
      // constant predictor: Brier is a function of the test labels only
      const y = r1.y;
      const brier = y.reduce((s, v) => s + (expected - v) ** 2, 0) / y.length;
      expect(got[30]!.e.brier).toBeCloseTo(brier, 10);
      const b0 = y.reduce((s, v) => s + (0.5 - v) ** 2, 0) / y.length;
      expect(got[0]!.e.brier).toBeCloseTo(b0, 10);
    });

    it("(f) never sees the reviewer's own outcomes: flipping their window labels changes (d) but not (f)", async () => {
      const raws = await collect();
      const before = await evaluate(raws, tick);
      const flipped = raws.map((r) =>
        r.reviewer === "r1"
          ? { ...r, levels: { ...r.levels, 30: { ...r.levels[30]!, window: r.levels[30]!.window.map((w) => ({ ...w, y: (1 - w.y) as 0 | 1 })) } } }
          : r,
      );
      const after = await evaluate(flipped, tick);
      const b = before.find((r) => r.reviewer === "r1")!.levels[30]!;
      const a = after.find((r) => r.reviewer === "r1")!.levels[30]!;
      expect(a.f).toEqual(b.f);
      expect(a.d.brier).not.toBeCloseTo(b.d.brier, 6);
      // …and with only the pooled prior (f) equals the personal (d) at n = 0, where no outcomes exist
      expect(before.find((r) => r.reviewer === "r2")!.levels[0]!.f.brier).toBeCloseTo(before.find((r) => r.reviewer === "r2")!.levels[0]!.d.brier, 10);
    });

    it("(g) reuses cached scores (no LLM calls) and never sees the reviewer's own test labels or future outcomes", async () => {
      const raws = await collect();
      const { llm, requests } = mockLlm();
      const before = await evaluate(raws, tick);
      expect(requests).toHaveLength(0); // evaluate() has no LLM handle at all
      const r1 = before.find((r) => r.reviewer === "r1")!.levels[30]!;
      for (const v of [r1.g.brier, r1.g.ece, r1.g.accuracy]) expect(Number.isFinite(v)).toBe(true);
      // changing r1's own window labels changes (g); changing only r1's *test* labels cannot change its predictions
      const flippedWindow = raws.map((r) =>
        r.reviewer === "r1" ? { ...r, levels: { ...r.levels, 30: { ...r.levels[30]!, window: r.levels[30]!.window.map((w) => ({ ...w, y: (1 - w.y) as 0 | 1 })) } } } : r,
      );
      const after = await evaluate(flippedWindow, tick);
      expect(after.find((r) => r.reviewer === "r1")!.levels[30]!.g.brier).not.toBeCloseTo(r1.g.brier, 6);
      // at n = 0 there are no outcomes, so (g) is the pooled a·logit + b recalibration alone and differs from raw (a)
      const r2 = before.find((r) => r.reviewer === "r2")!.levels[0]!;
      expect(r2.g.brier).not.toBeCloseTo(r2.a.brier, 6);
      void llm;
    });

    it("poolLevels pins the prior to the chosen windows, so extra levels cannot move primary numbers", async () => {
      // Others' level-10 windows say "always rejected", their level-30 windows say "always approved", same raw score 0.9.
      const pred = (p: number) => ({ p, costUsd: 0, latencyMs: 0, parsed: true });
      const win = (n: number, y: 0 | 1) => Array.from({ length: n }, () => ({ p: 0.9, pa: 0.9, y }));
      const mkRev = (name: string, windowed: boolean): import("../../src/bench/github/runner.js").ReviewerRaw => ({
        reviewer: name,
        historyLen: 40,
        y: [1, 1],
        repos: ["o/r", "o/r"],
        baseRate: [pred(0.5), pred(0.5)],
        levels: {
          10: { a: [pred(0.9), pred(0.9)], d: [pred(0.9), pred(0.9)], window: windowed ? win(10, 0) : [] },
          30: { a: [pred(0.9), pred(0.9)], d: [pred(0.9), pred(0.9)], window: windowed ? win(30, 1) : [] },
        },
      });
      const raws = [mkRev("target", false), mkRev("o1", true), mkRev("o2", true), mkRev("o3", true)];
      const t = (res: Awaited<ReturnType<typeof evaluate>>) => res.find((r) => r.reviewer === "target")!.levels[10]!.d.brier;
      const bigPool = await evaluate(raws, () => 0); // others' largest window (30, all approved) → prior pushes 0.9 up
      const pinned = await evaluate(raws, () => 0, [10]); // others' level-10 windows (all rejected) → prior pushes 0.9 down
      expect(t(bigPool)).toBeLessThan(0.05);
      expect(t(pinned)).toBeGreaterThan(0.8);
    });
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
      expect(rows.find((r) => r.n === 40)!.calls).toBe(5 * (2 * 10 + 2 * 40));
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

  describe("extendedFirst", () => {
    // Four reviewers: r1, r2 have plenty of not_approved (extended-eligible); t1, t2 have only 2.
    const mk = (name: string, offset: number, every: number): ReviewerEventsT =>
      Array.from({ length: 60 }, (_, i) => ({
        ...ev(offset + i, i % every === 0 ? "not_approved" : "approved", { title: `${name}-pr-${i}` }, `2026-03-${String(1 + Math.floor(i / 3)).padStart(2, "0")}T${String(i % 3).padStart(2, "0")}:00:00Z`),
        reviewer: name,
      }));
    type ReviewerEventsT = ReviewEvent[];
    const hs = new Map<string, ReviewEvent[]>([
      ["t1", mk("t1", 100, 30)], // 2 not_approved → not eligible for the extended level
      ["r1", mk("r1", 200, 3)],
      ["t2", mk("t2", 300, 30)],
      ["r2", mk("r2", 400, 3)],
    ]);
    const all = [...hs.values()].flat();
    const ext = { n: 40, minReviews: 50, minMinority: 10 };
    const base: RunConfig = { ...cfg, levels: [0, 10], extended: [ext] };

    it("processes extended-eligible reviewers first and gives them every level", async () => {
      const m = meteredLlm(mockLlm().llm, { maxCostUsd: 100 });
      const order: string[] = [];
      const res = await collectPredictions({ histories: hs, allEvents: all, llm: m, config: { ...base, extendedFirst: true }, log: (x) => order.push(x.split(":")[0]!) });
      const firstTail = order.findIndex((x) => x === "t1" || x === "t2");
      expect(order.slice(0, firstTail).every((x) => x === "r1" || x === "r2")).toBe(true);
      expect(res.reviewers.filter((r) => r.levels[40]).map((r) => r.reviewer).sort()).toEqual(["r1", "r2"]);
      expect(res.truncated).toBe(false);
    });

    it("when the budget dies, the cut falls on primary-only reviewers and the extended panel is complete", async () => {
      const probe = meteredLlm(mockLlm().llm, { maxCostUsd: 100 });
      await collectPredictions({ histories: new Map([["r1", hs.get("r1")!], ["r2", hs.get("r2")!]]), allEvents: all, llm: probe, config: { ...base, extendedFirst: true } });
      const m = meteredLlm(mockLlm().llm, { maxCostUsd: probe.spent + 0.0008 }); // enough for r1+r2, only a bit of t1
      const res = await collectPredictions({ histories: hs, allEvents: all, llm: m, config: { ...base, extendedFirst: true } });
      expect(res.truncated).toBe(true);
      expect(res.primaryTail).toBe(true);
      expect(res.extendedOnly).toBe(false);
      expect(res.reviewers.map((r) => r.reviewer)).toEqual(expect.arrayContaining(["r1", "r2"]));
      expect(res.reviewers.filter((r) => r.levels[40])).toHaveLength(2);
      expect(res.reviewers.length).toBeLessThan(4);
    });
  });
});
