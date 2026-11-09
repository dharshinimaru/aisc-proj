import { describe, expect, it } from "vitest";
import { FrontierEngine } from "../../src/core/engine/frontier.js";
import { EngineRefusalError } from "../../src/core/engine/refusal.js";
import type { EngineLlm } from "../../src/core/engine/llm.js";
import type { EngineInput } from "../../src/shared/decision.js";

const fake = (payload: unknown, calls: unknown[] = []): EngineLlm => ({
  async complete(args) {
    calls.push(args);
    return { text: JSON.stringify(payload), inputTokens: 1000, outputTokens: 200 };
  },
});

const input = (over: Partial<EngineInput> = {}): EngineInput => ({
  domain: "travel", state: { route: "SFO-JFK" }, userState: null,
  questions: {
    seat: { type: "choice", options: ["aisle", "window"], instructions: "seat?" },
    ok: { type: "noul", instructions: "book it?" },
    stars: { type: "score", min: 1, max: 3, instructions: "rate" },
  },
  ...over,
});

describe("FrontierEngine", () => {
  it("answers all questions in one call, renormalizes and drops undeclared options", async () => {
    const calls: unknown[] = [];
    const e = new FrontierEngine({ llm: fake({
      answers: { seat: { aisle: 3, window: 1, middle: 9 }, ok: { yes: 0.8 }, stars: { "1": 0, "2": 1, "3": 1 } },
      why: "Prefers aisle.",
    }, calls) });
    const out = await e.score(input());
    expect(calls).toHaveLength(1);
    expect(out.raw.seat).toEqual({ type: "choice", distribution: { aisle: 0.75, window: 0.25 } });
    expect(out.raw.ok).toEqual({ type: "noul", p: 0.8 });
    expect(out.raw.stars).toEqual({ type: "score", distribution: { "1": 0, "2": 0.5, "3": 0.5 } });
    expect(out.why).toBe("Prefers aisle.");
    expect(out.engine_version).toBe("frontier-claude-haiku-5-5-v1");
    expect(out.cost_usd).toBeCloseTo((1000 * 0.1 + 200 * 0.5) / 1e6);
  });

  it("falls back to uniform for degenerate distributions and clamps p", async () => {
    const e = new FrontierEngine({ llm: fake({ answers: { seat: { aisle: -1, window: "x" }, ok: { yes: 4 }, stars: {} }, why: "" }) });
    const out = await e.score(input());
    expect(out.raw.seat).toEqual({ type: "choice", distribution: { aisle: 0.5, window: 0.5 } });
    expect(out.raw.ok).toEqual({ type: "noul", p: 1 });
  });

  it("rejects missing answers, bad JSON and bad questions", async () => {
    await expect(new FrontierEngine({ llm: fake({ answers: {}, why: "" }) }).score(input())).rejects.toThrow(/missing answer/);
    const bad: EngineLlm = { complete: async () => ({ text: "nope", inputTokens: 1, outputTokens: 1 }) };
    await expect(new FrontierEngine({ llm: bad }).score(input())).rejects.toThrow(/invalid JSON/);
    await expect(new FrontierEngine({ llm: fake({}) }).score(input({ questions: { q: { type: "choice", options: ["a"], instructions: "x" } } }))).rejects.toThrow(/options/);
  });

  it("refuses protected attributes and third-party credit/hiring/housing before calling the model", async () => {
    const calls: unknown[] = [];
    const e = new FrontierEngine({ llm: fake({}, calls) });
    await expect(e.score(input({ questions: { q: { type: "noul", instructions: "Is this person likely gay?" } } }))).rejects.toBeInstanceOf(EngineRefusalError);
    await expect(e.score(input({ domain: "hiring", questions: { q: { type: "noul", instructions: "Should we interview this candidate?" } } }))).rejects.toBeInstanceOf(EngineRefusalError);
    await expect(e.score(input({ domain: "housing", state: { applicant: "tenant screening" }, questions: { q: { type: "noul", instructions: "approve?" } } }))).rejects.toBeInstanceOf(EngineRefusalError);
    expect(calls).toHaveLength(0);
  });

  it("only sends verified preferences to the model", async () => {
    const calls: { user: string }[] = [];
    const e = new FrontierEngine({ llm: fake({ answers: { seat: { aisle: 1, window: 1 }, ok: { yes: 0.5 }, stars: { "1": 1, "2": 1, "3": 1 } }, why: "" }, calls) });
    await e.score(input({ userState: { user: "u", domain: "travel", updated_at: "", recent_decision_ids: [], stated_goals: [], preferences: [
      { text: "likes aisle", support: 3, contradictions: 0, verified: true },
      { text: "unverified-thing", support: 1, contradictions: 0, verified: false },
    ] } }));
    expect(calls[0]!.user).toContain("likes aisle");
    expect(calls[0]!.user).not.toContain("unverified-thing");
  });
});
