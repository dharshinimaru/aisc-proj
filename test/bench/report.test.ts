import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runGithubBench } from "../../src/bench/github/bench.js";
import { aggregate, gate, renderMarkdown } from "../../src/bench/github/report.js";
import type { Metrics, ReviewerResult } from "../../src/bench/github/runner.js";
import type { PrRecord } from "../../src/bench/github/types.js";
import { mockLlm } from "./helpers.js";

const m = (ece: number, brier = 0.2): Metrics => ({ n: 30, accuracy: 0.7, brier, ece, costPerDecision: 0.001, latencyMs: 100, parseFailures: 0 });
function results(count: number, eceA: number, eceD: number, brierD = 0.2, n = 50): ReviewerResult[] {
  return Array.from({ length: count }, (_, i) => {
    const jitter = (i % 5) * 0.002; // some spread so the bootstrap CI is non-degenerate
    return {
      reviewer: `r${i}`,
      testSize: 30,
      testApprovalRate: 0.8,
      levels: { [n]: { z: m(0.4), c: m(0.1), a: m(eceA + jitter), d0: m(eceA), d: m(eceD + jitter, brierD) } },
    };
  });
}

describe("gate", () => {
  const lv = (r: ReviewerResult[], levels = [25, 50]) => aggregate(r, levels);
  const both = (a: number, d: number, count = 60, brierD = 0.2) => [...results(count, a, d, brierD, 25), ...results(count, a, d, brierD, 50).map((r, i) => ({ ...r, reviewer: `s${i}` }))];

  it("PASS when (d) has clearly lower ECE at both gate levels with ≥50 reviewers", () => {
    expect(gate(lv(both(0.3, 0.1))).verdict).toBe("PASS");
  });
  it("FAIL when (d) is not better on ECE", () => {
    expect(gate(lv(both(0.1, 0.12))).verdict).toBe("FAIL");
  });
  it("FAIL when ECE improves but Brier is materially worse", () => {
    expect(gate(lv(both(0.3, 0.1, 60, 0.25))).verdict).toBe("FAIL");
  });
  it("INCONCLUSIVE when underpowered (<50 reviewers) even if (d) looks better", () => {
    const g = gate(lv(both(0.3, 0.1, 10)));
    expect(g.verdict).toBe("INCONCLUSIVE");
    expect(g.levels.every((l) => l.status === "underpowered")).toBe(true);
  });
  it("INCONCLUSIVE when a gate level has no reviewers", () => {
    expect(gate(lv(results(60, 0.3, 0.1, 0.2, 25))).verdict).toBe("INCONCLUSIVE");
  });
  it("INCONCLUSIVE when the CI straddles zero", () => {
    const noisy = results(60, 0.2, 0.2, 0.2, 50).map((r, i) => {
      const l = r.levels[50]!;
      return { ...r, levels: { 50: { ...l, d: m(0.2 + (i % 2 ? -0.1 : 0.1005)) } } };
    });
    const g = gate(aggregate(noisy, [50]), { gateLevels: [50], minReviewers: 50 });
    expect(g.verdict).toBe("INCONCLUSIVE");
  });
  it("is INCONCLUSIVE with no data at all", () => {
    expect(gate([]).verdict).toBe("INCONCLUSIVE");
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
    expect(report.gate.verdict).toBe("INCONCLUSIVE"); // 3 reviewers, and no gate levels at 50/200
    expect(report.spendUsd).toBeGreaterThan(0);

    const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    expect(json.gate.verdict).toBe("INCONCLUSIVE");
    expect(json.perReviewer).toHaveLength(3);
    const md = readFileSync(join(dir, "report.md"), "utf8");
    expect(md).toContain("## Phase 1 gate: **INCONCLUSIVE**");
    
    expect(md).toContain("(d) Personify");
    expect(md).toContain("(z) always-approve (p = 1)");
    expect(md).toContain("| n past | reviewers | approve rate | predictor | Brier | ECE | cost / decision | latency ms | accuracy (secondary) |");
    expect(md).toContain("Accuracy is secondary");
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

  it("reports a truncated run when the budget is exhausted", async () => {
    const dir = fixtureDir();
    const { llm } = mockLlm();
    const report = await runGithubBench({ dir, llm, maxCostUsd: 0.002, minReviews: 60, minMinority: 0, config: { levels: [0, 10], testSize: 10, contextCap: 40, concurrency: 2 } });
    expect(report.truncated).toBe(true);
    expect(renderMarkdown(report)).toContain("Truncated");
  });
});
