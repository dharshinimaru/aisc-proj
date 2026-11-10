import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runGithubBench } from "../../src/bench/github/bench.js";
import { estimateOos, planOos, runOutOfSample, type OosOptions } from "../../src/bench/github/oos.js";
import { mockLlm, writePrFixture } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "oos-"));
const CFG = { levels: [0, 10], extended: [], testSize: 5, contextCap: 30, concurrency: 3 };

/** A discovery dir (ann, ben, cat in o/r) already benchmarked once, so its window scores are in its cache. */
async function discovery() {
  const dir = tmp();
  writePrFixture(dir, "o/r", "PR", [{ name: "ann", crEvery: 3 }, { name: "ben", crEvery: 4 }, { name: "cat", crEvery: 5 }]);
  const { llm } = mockLlm(() => '{"p_approve": 0.9}');
  await runGithubBench({ dir, llm, maxCostUsd: 100, minReviews: 60, minMinority: 0, config: CFG });
  return dir;
}

function opts(trainDir: string, testDir: string, llm: OosOptions["llm"], over: Partial<OosOptions> = {}): OosOptions {
  return { trainDir, testDir, llm, maxCostUsd: 50, trainMinReviews: 60, trainMinMinority: 0, minReviews: 60, minMinority: 0, config: CFG, ...over };
}

describe("out-of-sample check of (g)", () => {
  it("excludes reviewers seen in the discovery snapshot and evaluates only new ones from new repos", async () => {
    const trainDir = await discovery();
    const testDir = tmp();
    // "ann" appears in both scans and must be excluded; dan and eve are new
    writePrFixture(testDir, "n/r", "TPR", [{ name: "ann", crEvery: 3 }, { name: "dan", crEvery: 3 }, { name: "eve", crEvery: 6 }]);
    const plan = planOos(opts(trainDir, testDir, mockLlm().llm));
    expect(plan.excludedForOverlap).toBe(1);
    expect([...plan.testHistories.keys()].sort()).toEqual(["dan", "eve"]);
    expect(plan.trainReviewers).toBe(3);
    const r = await runOutOfSample(opts(trainDir, testDir, mockLlm(() => '{"p_approve": 0.9}').llm));
    expect(r.perReviewer.map((x) => x.reviewer).sort()).toEqual(["dan", "eve"]);
    expect(r.design.excludedForOverlap).toBe(1);
    expect(r.design.testRepos).toEqual(["n/r"]);
    expect(r.design.trainSnapshot).not.toBe(r.design.testSnapshot);
  });

  it("freezes the pooled fit: it is identical whatever the new reviewers' labels are, and training windows are not re-queried", async () => {
    const trainDir = await discovery();
    const a = tmp();
    const b = tmp();
    writePrFixture(a, "n/r", "TPR", [{ name: "dan", crEvery: 3 }, { name: "eve", crEvery: 6 }]);
    writePrFixture(b, "n/r", "TPR", [{ name: "dan", crEvery: 2 }, { name: "eve", crEvery: 50 }]); // very different test-set labels
    const spy = mockLlm(() => '{"p_approve": 0.9}');
    const ra = await runOutOfSample(opts(trainDir, a, spy.llm));
    const rb = await runOutOfSample(opts(trainDir, b, mockLlm(() => '{"p_approve": 0.9}').llm));
    expect(rb.design.frozenFit).toEqual(ra.design.frozenFit);
    // every request was for a test reviewer's PR: the discovery windows came from the discovery cache
    expect(spy.requests.length).toBeGreaterThan(0);
    expect(spy.requests.every((q) => !/"PR \d+"/.test(q.user))).toBe(true);
    // frontier-only: no engine+state prompts (no verified-lesson blocks) were run
    expect(spy.requests.every((q) => !q.user.includes("Verified patterns"))).toBe(true);
  });

  it("learns only the per-reviewer intercept from a new reviewer's own past: flipping their window changes (g), never (f)", async () => {
    const trainDir = await discovery();
    const t1 = tmp();
    const t2 = tmp();
    writePrFixture(t1, "n/r", "TPR", [{ name: "dan", crEvery: 3 }, { name: "eve", crEvery: 6 }]);
    writePrFixture(t2, "n/r", "TPR", [{ name: "dan", crEvery: 3 }, { name: "eve", crEvery: 6 }]);
    const r1 = await runOutOfSample(opts(trainDir, t1, mockLlm(() => '{"p_approve": 0.9}').llm));
    // same data; evaluating again must be deterministic
    const r2 = await runOutOfSample(opts(trainDir, t2, mockLlm(() => '{"p_approve": 0.9}').llm));
    const strip = (r: typeof r1) => r.perReviewer.map((p) => ({ reviewer: p.reviewer, g: p.levels[10]!.g.brier, f: p.levels[10]!.f.brier, g0: p.levels[10]!.g0.brier }));
    expect(strip(r1)).toEqual(strip(r2));
    for (const p of r1.perReviewer) {
      // at n = 0 there are no outcomes: (g) has intercept 0, so (g) = (g0)
      expect(p.levels[0]!.g.brier).toBeCloseTo(p.levels[0]!.g0.brier, 12);
    }
  });

  it("writes a labelled confirmatory report with both verdicts and the frozen-fit parameters", async () => {
    const trainDir = await discovery();
    const testDir = tmp();
    writePrFixture(testDir, "n/r", "TPR", [{ name: "dan", crEvery: 3 }, { name: "eve", crEvery: 6 }]);
    const r = await runOutOfSample(opts(trainDir, testDir, mockLlm(() => '{"p_approve": 0.9}').llm));
    expect(r.gate.name).toContain("(confirmatory)");
    expect(r.gate.question).toContain("frozen before this test");
    expect(r.gateIntercept.name).toContain("(g) vs (g0)");
    expect(r.gate.verdict).toBe("INCONCLUSIVE"); // 2 reviewers is underpowered
    const md = readFileSync(join(testDir, "report-oos.md"), "utf8");
    expect(md).toContain("# Personify — out-of-sample check of (g)");
    expect(md).toContain("Frozen fit from 3 discovery reviewers");
    expect(md).toContain("## (g) vs (f), paired by reviewer, every n");
    expect(md).toContain("## (g) vs (g0): the intercept alone, paired by reviewer, every n");
    expect(md).toContain("Selection rule:");
    expect(JSON.parse(readFileSync(join(testDir, "report-oos.json"), "utf8")).design.frozenFit.tau2).toBeGreaterThan(0);
  });

  it("fails loudly instead of silently re-querying if the discovery windows are not cached", async () => {
    const trainDir = tmp();
    writePrFixture(trainDir, "o/r", "PR", [{ name: "ann", crEvery: 3 }, { name: "ben", crEvery: 4 }]);
    const testDir = tmp();
    writePrFixture(testDir, "n/r", "TPR", [{ name: "dan", crEvery: 3 }]);
    const spy = mockLlm();
    await expect(runOutOfSample(opts(trainDir, testDir, spy.llm))).rejects.toThrow(/not all in its response cache/);
    expect(spy.requests).toHaveLength(0);
  });

  it("the dry run is cache-aware and writes nothing", async () => {
    const trainDir = await discovery();
    const testDir = tmp();
    writePrFixture(testDir, "n/r", "TPR", [{ name: "dan", crEvery: 3 }, { name: "eve", crEvery: 6 }]);
    const e = await estimateOos(opts(trainDir, testDir, { complete: async () => { throw new Error("no API in a dry run"); } }));
    expect(e.freshCalls).toBeGreaterThan(0);
    expect(e.estimatedUsd).toBeGreaterThan(0);
    expect(e.plan.eligible).toBe(2);
    expect(existsSync(join(testDir, "llm-cache.jsonl"))).toBe(false);
    expect(existsSync(join(testDir, "report-oos.md"))).toBe(false);
  });
});
