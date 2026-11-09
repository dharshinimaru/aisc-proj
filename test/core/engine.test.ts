import { describe, expect, it } from "vitest";
import { FrontierEngine } from "../../src/core/engine/frontier.js";
import { EngineRefusalError } from "../../src/core/engine/refusal.js";
import type { EngineLlm } from "../../src/core/engine/llm.js";
import type { EngineInput, UserStateSnapshot } from "../../src/shared/decision.js";
import { buildWhy, WHY_MAX } from "../../src/core/engine/why.js";
import { answerFromStrongPreferences } from "../../src/core/engine/strongPrefs.js";
import { costUsd } from "../../src/core/engine/pricing.js";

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
    expect(out.why).toBe("Based on your past decisions in travel.");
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

const snap = (prefs: [string, number, number, boolean][]): UserStateSnapshot => ({
  user: "u", domain: "travel", updated_at: "", recent_decision_ids: [], stated_goals: [],
  preferences: prefs.map(([text, support, contradictions, verified]) => ({ text, support, contradictions, verified })),
});

describe("why is templated, never model- or caller-written", () => {
  it("ignores any free text the model returns and never echoes state/context tokens", async () => {
    const T = ["TOKEN_STATE_8f3a", "TOKEN_CTX_91bc", "TOKEN_MODEL_77de"];
    const e = new FrontierEngine({ llm: fake({
      answers: { seat: { aisle: 3, window: 1 }, ok: { yes: 0.8 }, stars: { "1": 1, "2": 1, "3": 1 } },
      why: `leaks ${T[2]} ${T[0]} ${T[1]}`, supporting: [0, 5, -1, 0, "x"],
    }) });
    const out = await e.score(input({
      state: { note: T[0], nested: { deep: T[0] } }, context: `history ${T[1]}`,
      userState: snap([["prefers aisle seats", 3, 0, true], ["unverified", 1, 0, false]]),
    }));
    expect(out.why).toBe('Chose "yes": prefers aisle seats'); // most confident answer is the yes/no; only index 0 is valid; deduped
    for (const t of T) expect(JSON.stringify(out)).not.toContain(t);
  });

  it("falls back to the domain sentence with no supporting preferences, and caps at 140 chars", () => {
    expect(buildWhy("coding", [], "squash")).toBe("Based on your past decisions in coding.");
    const long = buildWhy("coding", ["x".repeat(100), "y".repeat(100)], "z".repeat(80));
    expect(long.length).toBeLessThanOrEqual(WHY_MAX);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("strong-preference fast path (no model call)", () => {
  const q = { pick: { type: "choice" as const, options: ["squash", "merge", "rebase"], instructions: "strategy?" } };
  it("answers without calling the model, at zero cost, with the preference's own evidence", async () => {
    const calls: unknown[] = [];
    const e = new FrontierEngine({ llm: fake({}, calls) });
    const out = await e.score(input({ questions: q, userState: snap([["always uses squash merges", 8, 0, true]]) }));
    expect(calls).toHaveLength(0);
    expect(out.cost_usd).toBe(0);
    expect(out.engine_version).toBe("frontier-claude-haiku-5-5-v1:prefs");
    const d = (out.raw.pick as { distribution: Record<string, number> }).distribution;
    expect(d.squash).toBeCloseTo(0.9);
    expect(d.merge).toBeCloseTo(0.05);
    expect(out.why).toBe('Chose "squash": always uses squash merges');
  });

  it("does not skip when support is weak, contradicted, unverified, ambiguous, conflicting or non-choice", () => {
    const run = (prefs: [string, number, number, boolean][], questions = q) => answerFromStrongPreferences(input({ questions, userState: snap(prefs) }));
    expect(run([["uses squash", 7, 0, true]])).toBeNull();
    expect(run([["uses squash", 9, 1, true]])).toBeNull();
    expect(run([["uses squash", 9, 0, false]])).toBeNull();
    expect(run([["prefers squash over rebase", 9, 0, true]])).toBeNull();
    expect(run([["uses squash", 9, 0, true], ["uses rebase", 9, 0, true]])).toBeNull();
    expect(run([["uses squash", 9, 0, true]], { ...q, ok: { type: "noul", instructions: "x" } } as never)).toBeNull();
    expect(run([["uses squash", 9, 0, true]])).not.toBeNull();
  });
});

describe("cost", () => {
  it("prices cache reads at 0.1x and writes at 1.25x of input", () => {
    const base = costUsd("claude-haiku-5-5", { inputTokens: 1000, outputTokens: 0 });
    expect(costUsd("claude-haiku-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1000 })).toBeCloseTo(base * 0.1);
    expect(costUsd("claude-haiku-5-5", { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1000 })).toBeCloseTo(base * 1.25);
  });
});
