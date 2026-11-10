import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { BudgetExceededError, costUsd, meteredLlm, withNetworkRetry } from "../../src/bench/github/llm.js";
import { mineLessons } from "../../src/bench/github/lessons.js";
import { buildUserPrompt } from "../../src/bench/github/prompt.js";
import { predictFrontier, predictPersonifyRaw, RepoBaseRate } from "../../src/bench/github/predictors.js";
import type { ReviewEvent } from "../../src/bench/github/types.js";
import { ev, mockLlm, pr } from "./helpers.js";

describe("RepoBaseRate (c)", () => {
  const events = [
    ev(1, "approved", {}, "2026-01-01T00:00:00Z"),
    ev(2, "approved", {}, "2026-01-02T00:00:00Z"),
    ev(3, "not_approved", {}, "2026-01-03T00:00:00Z"),
    ev(4, "approved", { repo: "x/y" }, "2026-01-02T12:00:00Z"),
  ];
  const br = new RepoBaseRate(events);
  it("uses only reviews strictly before the cutoff, Laplace smoothed", () => {
    expect(br.predict("o/r", "2026-01-03T00:00:00Z").p).toBeCloseTo((2 + 1) / (2 + 2));
    expect(br.predict("o/r", "2026-01-04T00:00:00Z").p).toBeCloseTo((2 + 1) / (3 + 2));
  });
  it("falls back to the global rate for an unseen repo, and to 0.5 with no data", () => {
    expect(br.predict("never/seen", "2026-01-04T00:00:00Z").p).toBeCloseTo(4 / 6);
    expect(br.predict("o/r", "2025-01-01T00:00:00Z").p).toBe(0.5);
  });
});

describe("lessons (verified user state)", () => {
  const label = (n: number) => `bug${n}`;
  it("promotes a pattern only with support ≥3 and contradictions ≤ 1/3 of support, and lift over base rate", () => {
    // 6 PRs labeled "risky": 4 CR (support 4), 1 approved (contradiction 1 ≤ 4/3) → verified.
    // 40 plain approvals make base CR rate low, so lift is real.
    const h: ReviewEvent[] = [];
    let n = 1;
    for (let i = 0; i < 4; i++) h.push(ev(n++, "not_approved", { labels: ["risky"], title: label(n) }));
    h.push(ev(n++, "approved", { labels: ["risky"] }));
    for (let i = 0; i < 40; i++) h.push(ev(n++, "approved", { labels: ["plain"] }));
    const lessons = mineLessons(h);
    const risky = lessons.find((l) => l.text.includes('"risky"'));
    expect(risky).toMatchObject({ support: 4, contradictions: 1, verified: true });
    expect(risky!.text).toMatch(/^Does not approve/);
  });
  it("does not promote with only 2 supporting outcomes, or with too many contradictions", () => {
    const few = [ev(1, "not_approved", { labels: ["x"] }), ev(2, "not_approved", { labels: ["x"] }), ...Array.from({ length: 30 }, (_, i) => ev(3 + i, "approved", { labels: ["y"] }))];
    expect(mineLessons(few).some((l) => l.text.includes('"x"'))).toBe(false);
    const noisy = [
      ...Array.from({ length: 3 }, (_, i) => ev(1 + i, "not_approved", { labels: ["z"] })),
      ...Array.from({ length: 3 }, (_, i) => ev(10 + i, "approved", { labels: ["z"] })), // 3 > 3/3
      ...Array.from({ length: 30 }, (_, i) => ev(20 + i, "approved", { labels: ["y"] })),
    ];
    expect(mineLessons(noisy).some((l) => l.text.includes('"z"'))).toBe(false);
  });
  it("does not promote a pattern that merely restates the base rate", () => {
    const allApprove = Array.from({ length: 30 }, (_, i) => ev(1 + i, "approved", { labels: ["a"] }));
    expect(mineLessons(allApprove)).toEqual([]);
  });
});

describe("prompt", () => {
  it("includes history oldest-first and the target, and verified patterns only when given", () => {
    const h = [ev(1, "approved"), ev(2, "not_approved")];
    const p = buildUserPrompt(h, pr(9, { title: "NEW TARGET" }));
    expect(p.indexOf("Change 1")).toBeLessThan(p.indexOf("Change 2"));
    expect(p).toContain("NEW TARGET");
    expect(p).not.toContain("Verified patterns");
  });
});

describe("LLM predictors (a) and (d) with a mocked LLM", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "llm-"));
  const base = (llm: ReturnType<typeof meteredLlm>) => ({ llm, model: "claude-haiku-5-5", contextCap: 5 });

  it("(a) returns the parsed probability, cost and latency; context is capped to the most recent reviews", async () => {
    const { llm, requests } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 1 });
    const hist = Array.from({ length: 10 }, (_, i) => ev(i + 1, "approved"));
    const p = await predictFrontier(base(m), hist, pr(99), "bob");
    expect(p).toMatchObject({ p: 0.9, parsed: true, latencyMs: 5 });
    expect(p.costUsd).toBeCloseTo(costUsd("claude-haiku-5-5", 1000, 20));
    expect(requests[0]!.user).toContain("Change 10");
    expect(requests[0]!.user).not.toContain("Change 5 "); // 5 oldest dropped
    expect(requests[0]!.user).toContain("(5, oldest first)");
  });

  it("falls back and flags parse failures", async () => {
    const { llm } = mockLlm(() => "I cannot say");
    const m = meteredLlm(llm, { maxCostUsd: 1 });
    const p = await predictFrontier(base(m), [ev(1, "approved"), ev(2, "not_approved")], pr(9), "bob");
    expect(p.parsed).toBe(false);
    expect(p.p).toBe(0.5);
  });

  it("(d) adds verified lessons to the prompt; with none, the prompt equals (a)'s and is served from cache", async () => {
    const { llm, requests } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 1 });
    const plain = Array.from({ length: 6 }, (_, i) => ev(i + 1, "approved"));
    await predictFrontier(base(m), plain, pr(99), "bob");
    await predictPersonifyRaw(base(m), plain, pr(99), "bob");
    expect(requests).toHaveLength(1);
    expect(m.calls).toEqual({ fresh: 1, cached: 1 });

    const withPattern = [
      ...Array.from({ length: 4 }, (_, i) => ev(20 + i, "not_approved", { labels: ["risky"] })),
      ...Array.from({ length: 30 }, (_, i) => ev(30 + i, "approved")),
    ];
    const spy = mockLlm();
    const m3 = meteredLlm(spy.llm, { maxCostUsd: 1 });
    await predictPersonifyRaw({ llm: m3, model: "claude-haiku-5-5", contextCap: 100 }, withPattern, pr(99), "bob");
    expect(spy.requests[0]!.user).toContain("Verified patterns");
    expect(spy.requests[0]!.user).toContain('labeled "risky"');
  });

  it("never leaks the target's outcome or future reviews: history passed is all the model sees", async () => {
    const { llm, requests } = mockLlm();
    const m = meteredLlm(llm, { maxCostUsd: 1 });
    await predictFrontier(base(m), [ev(1, "approved")], pr(2, { title: "target-title" }), "bob");
    expect(requests[0]!.user).not.toContain("=> CHANGES_REQUESTED");
    expect(requests[0]!.user.match(/=> /g)).toHaveLength(1);
  });
});

describe("meteredLlm", () => {
  it("enforces the budget on fresh spend only, and persists a cache across instances", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "cache-")), "c.jsonl");
    const { llm } = mockLlm();
    const req = { model: "claude-sonnet-5-5", system: "s", user: "u", maxTokens: 1024 };
    const m1 = meteredLlm(llm, { maxCostUsd: 1, cachePath: path });
    const r1 = await m1.complete(req);
    expect(r1.cached).toBe(false);
    expect(m1.spent).toBeCloseTo(r1.costUsd);

    const m2 = meteredLlm(llm, { maxCostUsd: 0, cachePath: path }); // zero budget, still served from cache
    expect((await m2.complete(req)).cached).toBe(true);
    expect(m2.spent).toBe(0);
    await expect(m2.complete({ ...req, user: "different" })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("withNetworkRetry", () => {
  const conn = () => new Anthropic.APIConnectionError({ message: "Connection error." });
  it("retries connection errors with backoff and then succeeds", async () => {
    let n = 0;
    const sleeps: number[] = [];
    const out = await withNetworkRetry(async () => { if (++n < 3) throw conn(); return "ok"; }, async (ms) => void sleeps.push(ms));
    expect(out).toBe("ok");
    expect(sleeps).toEqual([5000, 10000]);
  });
  it("gives up after the attempt limit, and never retries other errors", async () => {
    await expect(withNetworkRetry(async () => { throw conn(); }, async () => {}, 3)).rejects.toBeInstanceOf(Anthropic.APIConnectionError);
    let calls = 0;
    await expect(withNetworkRetry(async () => { calls++; throw new Error("bad request"); }, async () => {})).rejects.toThrow("bad request");
    expect(calls).toBe(1);
  });
});
