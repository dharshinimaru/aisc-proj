import { describe, it, expect, vi } from "vitest";
import type { Decision, Rule } from "../src/shared/schema.js";
import type { Evidence } from "../src/shared/contracts.js";
import { SonnetPredictor, choicesMatch } from "../src/engine/predictor.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

type PredictInput = Pick<Decision, "type" | "context" | "options" | "proposed">;

const baseInput = (p: Partial<PredictInput> = {}): PredictInput => ({
  type: "library_choice",
  context: { repo: "alpha", stack: ["ts"], phase: "prototype" },
  options: ["redis", "in-memory cache"],
  ...p,
});

const rule = (p: Partial<Rule> & { id: string }): Rule => ({
  text: "prefer in-memory caches for prototypes",
  decisionType: "library_choice",
  scope: { kind: "repo", repo: "alpha" },
  timesSeen: 3,
  strength: "strong",
  lastSeen: "2026-02-01T00:00:00.000Z",
  sourceDecisionIds: ["dec-src-1"],
  confirmedByUser: false,
  active: true,
  ...p,
});

const pastDecision = (i: number, p: Partial<Decision> = {}): Decision => ({
  id: `past-${i}`,
  userId: "user-private-7f3a",
  timestamp: `2026-01-${String(10 + i).padStart(2, "0")}T08:00:00.000Z`,
  source: "history",
  type: "library_choice",
  context: { repo: "alpha", stack: ["ts"], phase: "unknown" },
  options: ["redis", "in-memory cache"],
  proposed: "redis",
  chosen: "in-memory cache",
  signal: "answer",
  outcome: { status: "kept" },
  ...p,
});

const evidence = (p: Partial<Evidence> = {}): Evidence => ({
  rules: [rule({ id: "rule-1" })],
  similar: [],
  ...p,
});

/** Fake LLM returning a fixed string. */
function llmSays(text: string) {
  return { complete: vi.fn(async (_args: CompleteArgs) => text) };
}

const reply = (value: unknown) => llmSays(JSON.stringify(value));

describe("SonnetPredictor: choice must be one of the options", () => {
  it("returns the option label for an exact (case-insensitive) match", async () => {
    const p = new SonnetPredictor(reply({ choice: "REDIS", confidence: 0.8, ruleIds: [] }));
    const out = await p.predict(baseInput(), evidence());
    expect(out.choice).toBe("redis");
    expect(out.rawConfidence).toBe(0.8);
  });

  it("maps a loose match onto the option label", async () => {
    const p = new SonnetPredictor(reply({ choice: "in-memory", confidence: 0.6, ruleIds: [] }));
    const out = await p.predict(baseInput(), evidence());
    expect(out.choice).toBe("in-memory cache");
  });

  it("a choice that is not one of the options returns the zero-confidence fallback", async () => {
    const p = new SonnetPredictor(reply({ choice: "postgres", confidence: 0.95, ruleIds: ["rule-1"] }));
    const out = await p.predictDetailed(baseInput(), evidence());
    expect(out.choice).toBe("redis");
    expect(out.verdict).toBe("accept"); // fallback verdict
    expect(out.rawConfidence).toBe(0);
    expect(out.ruleIds).toEqual([]);
  });

  it("when the choice is not an option, the proposed text is the fallback choice at zero confidence", async () => {
    const p = new SonnetPredictor(reply({ choice: "postgres", confidence: 0.95 }));
    const out = await p.predictDetailed(baseInput({ proposed: "in-memory cache" }), evidence());
    expect(out.choice).toBe("in-memory cache");
    expect(out.verdict).toBe("accept");
    expect(out.rawConfidence).toBe(0);
  });

  it("verdict is accept iff the chosen option equals the proposed text (case-insensitive)", async () => {
    const same = new SonnetPredictor(reply({ choice: "REDIS", confidence: 0.8 }));
    expect((await same.predictDetailed(baseInput({ proposed: "redis" }), evidence())).verdict).toBe("accept");
    const other = new SonnetPredictor(reply({ choice: "in-memory cache", confidence: 0.8 }));
    expect((await other.predictDetailed(baseInput({ proposed: "redis" }), evidence())).verdict).toBe("reject");
  });
});

describe("SonnetPredictor: accept/reject verdict with no options", () => {
  const acceptInput = () => baseInput({ options: [], proposed: "npm install zod" });

  it("verdict accept maps the choice to the proposed text", async () => {
    const p = new SonnetPredictor(reply({ verdict: "accept", confidence: 0.9, ruleIds: [] }));
    const out = await p.predict(acceptInput(), evidence());
    expect(out.choice).toBe("npm install zod");
    expect(out.rawConfidence).toBe(0.9);
  });

  it("verdict reject without an instead maps the choice to 'reject' and has no instead", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", confidence: 0.7, ruleIds: [] }));
    const out = await p.predictDetailed(acceptInput(), evidence());
    expect(out.verdict).toBe("reject");
    expect(out.choice).toBe("reject");
    expect("instead" in out).toBe(false);
  });

  it("verdict reject with an instead uses the instead text as the choice", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", instead: "use redis", confidence: 0.7 }));
    const out = await p.predictDetailed(acceptInput(), evidence());
    expect(out.verdict).toBe("reject");
    expect(out.instead).toBe("use redis");
    expect(out.choice).toBe("use redis");
  });

  it("verdict must be exactly 'accept' or 'reject': a different case falls back", async () => {
    const p = new SonnetPredictor(reply({ verdict: "Accept", confidence: 0.9 }));
    const out = await p.predict(acceptInput(), evidence());
    expect(out).toEqual({ choice: "npm install zod", rawConfidence: 0, ruleIds: [] });
  });

  it("a choice field with a synonym (yes/accept) is no longer read as a verdict and falls back", async () => {
    const p = new SonnetPredictor(reply({ choice: "accept", confidence: 0.9 }));
    const out = await p.predict(acceptInput(), evidence());
    expect(out).toEqual({ choice: "npm install zod", rawConfidence: 0, ruleIds: [] });
  });
});

describe("SonnetPredictor: instead text (no options)", () => {
  it("with no options and no proposed, a reject's instead is the free-text choice", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", instead: "use vitest", confidence: 0.4 }));
    const out = await p.predictDetailed(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out.choice).toBe("use vitest");
    expect(out.instead).toBe("use vitest");
  });

  it("truncates a long instead to 80 characters", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", instead: "word ".repeat(60), confidence: 0.4 }));
    const out = await p.predictDetailed(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out.instead!.length).toBeLessThanOrEqual(80);
    expect(out.instead!.endsWith("…")).toBe(true);
    expect(out.choice).toBe(out.instead);
  });

  it("a whitespace-only instead is dropped and the choice becomes 'reject'", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", instead: "   ", confidence: 0.9 }));
    const out = await p.predictDetailed(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out.verdict).toBe("reject");
    expect("instead" in out).toBe(false);
    expect(out.choice).toBe("reject");
  });

  it("a non-string instead is dropped", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", instead: 42, confidence: 0.9 }));
    const out = await p.predictDetailed(baseInput({ options: [], proposed: undefined }), evidence());
    expect("instead" in out).toBe(false);
  });

  it("an accept with no proposed text uses 'accept' as the choice", async () => {
    const p = new SonnetPredictor(reply({ verdict: "accept", confidence: 0.9 }));
    const out = await p.predictDetailed(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out.verdict).toBe("accept");
    expect(out.choice).toBe("accept");
  });
});

describe("SonnetPredictor: confidence, rule ids, rationale", () => {
  it("clamps rawConfidence into [0, 1]", async () => {
    const high = new SonnetPredictor(reply({ choice: "redis", confidence: 1.7 }));
    expect((await high.predict(baseInput(), evidence())).rawConfidence).toBe(1);
    const low = new SonnetPredictor(reply({ choice: "redis", confidence: -0.3 }));
    expect((await low.predict(baseInput(), evidence())).rawConfidence).toBe(0);
  });

  it("non-numeric confidence becomes 0 but the choice is still used", async () => {
    const p = new SonnetPredictor(reply({ choice: "redis", confidence: "0.9" }));
    const out = await p.predict(baseInput(), evidence());
    expect(out.choice).toBe("redis");
    expect(out.rawConfidence).toBe(0);
  });

  it("missing confidence becomes 0", async () => {
    const p = new SonnetPredictor(reply({ choice: "redis" }));
    expect((await p.predict(baseInput(), evidence())).rawConfidence).toBe(0);
  });

  it("filters ruleIds to the rules in the evidence and dedupes them", async () => {
    const p = new SonnetPredictor(
      reply({ choice: "redis", confidence: 0.8, ruleIds: ["rule-1", "rule-x", "rule-1", 42, null] }),
    );
    const out = await p.predict(baseInput(), evidence({ rules: [rule({ id: "rule-1" }), rule({ id: "rule-2" })] }));
    expect(out.ruleIds).toEqual(["rule-1"]);
  });

  it("returns an empty ruleIds when ruleIds is not an array", async () => {
    const p = new SonnetPredictor(reply({ choice: "redis", confidence: 0.8, ruleIds: "rule-1" }));
    expect((await p.predict(baseInput(), evidence())).ruleIds).toEqual([]);
  });

  it("caps the rationale at 160 characters", async () => {
    const p = new SonnetPredictor(reply({ choice: "redis", confidence: 0.8, rationale: "because ".repeat(60) }));
    const out = await p.predict(baseInput(), evidence());
    expect(out.rationale).toBeDefined();
    expect(out.rationale!.length).toBeLessThanOrEqual(160);
    expect(out.rationale!.endsWith("…")).toBe(true);
  });

  it("omits the rationale when it is missing or empty", async () => {
    const missing = new SonnetPredictor(reply({ choice: "redis", confidence: 0.8 }));
    expect("rationale" in (await missing.predict(baseInput(), evidence()))).toBe(false);
    const empty = new SonnetPredictor(reply({ choice: "redis", confidence: 0.8, rationale: "" }));
    expect("rationale" in (await empty.predict(baseInput(), evidence()))).toBe(false);
  });

  it("predict() strips verdict and instead from the output", async () => {
    const p = new SonnetPredictor(reply({ verdict: "reject", instead: "use redis", confidence: 0.7 }));
    const out = await p.predict(baseInput({ options: [], proposed: "npm i zod" }), evidence());
    expect("verdict" in out).toBe(false);
    expect("instead" in out).toBe(false);
  });
});

describe("SonnetPredictor: fallback on bad or failing LLM", () => {
  const fallbackOut = { choice: "redis", rawConfidence: 0, ruleIds: [] };

  it("unparsable LLM text returns the fallback", async () => {
    const p = new SonnetPredictor(llmSays("Sorry, I cannot decide."));
    expect(await p.predict(baseInput(), evidence())).toEqual(fallbackOut);
  });

  it("a JSON array instead of an object returns the fallback", async () => {
    const p = new SonnetPredictor(reply([{ choice: "redis" }]));
    expect(await p.predict(baseInput(), evidence())).toEqual(fallbackOut);
  });

  it("a missing choice on a multiple-choice question returns the zero-confidence fallback", async () => {
    const p = new SonnetPredictor(reply({ confidence: 0.9, ruleIds: ["rule-1"] }));
    expect(await p.predict(baseInput(), evidence())).toEqual({
      choice: "redis",
      rawConfidence: 0,
      ruleIds: [],
    });
  });

  it("a yes/no question with no verdict field returns the fallback", async () => {
    const p = new SonnetPredictor(reply({ confidence: 0.9 }));
    expect(await p.predict(baseInput({ options: [], proposed: "npm i zod" }), evidence())).toEqual({
      choice: "npm i zod",
      rawConfidence: 0,
      ruleIds: [],
    });
  });

  it("an LLM that throws returns the fallback instead of rejecting", async () => {
    const llm = {
      complete: vi.fn(async () => {
        throw new Error("rate limited");
      }),
    };
    const p = new SonnetPredictor(llm);
    await expect(p.predict(baseInput(), evidence())).resolves.toEqual(fallbackOut);
  });
});

describe("SonnetPredictor: prompt contents", () => {
  it("calls the Sonnet model and sends only rule id/text/strength and at most 5 similar decisions", async () => {
    const llm = reply({ choice: "redis", confidence: 0.8, ruleIds: [] });
    const p = new SonnetPredictor(llm);
    const ev = evidence({
      rules: [rule({ id: "rule-1", conditions: ["only for prototypes"], lastSeen: "2026-02-02T00:00:00.000Z" })],
      similar: Array.from({ length: 7 }, (_, i) => pastDecision(i)),
    });
    await p.predict(baseInput({ proposed: "redis" }), ev);

    const args = llm.complete.mock.calls[0]![0] as CompleteArgs;
    expect(args.model).toBe(MODELS.sonnet);
    const payload = JSON.parse(args.user) as {
      rules: Array<Record<string, unknown>>;
      similarPastDecisions: Array<Record<string, unknown>>;
    };

    expect(payload.rules).toHaveLength(1);
    expect(Object.keys(payload.rules[0]!).sort()).toEqual(["id", "strength", "text"]);
    expect(payload.rules[0]).toEqual({
      id: "rule-1",
      text: "prefer in-memory caches for prototypes",
      strength: "strong",
    });

    expect(payload.similarPastDecisions).toHaveLength(5);
    for (const s of payload.similarPastDecisions) {
      expect(Object.keys(s).sort()).toEqual(["chosen", "options", "proposed", "type"]);
    }
  });

  it("sends verdict and instead (not chosen) for reject-kind similar decisions", async () => {
    const llm = reply({ verdict: "accept", confidence: 0.8 });
    const p = new SonnetPredictor(llm);
    await p.predict(
      baseInput({ options: [], proposed: "npm i zod" }),
      evidence({
        similar: [pastDecision(0, { options: [], proposed: "npm i left-pad", chosen: "dont add deps", signal: "correction" })],
      }),
    );
    const payload = JSON.parse((llm.complete.mock.calls[0]![0] as CompleteArgs).user) as {
      similarPastDecisions: Array<Record<string, unknown>>;
    };
    expect(payload.similarPastDecisions[0]).toEqual({
      type: "library_choice",
      options: [],
      proposed: "npm i left-pad",
      verdict: "reject",
      instead: "dont add deps",
    });
  });

  it("does not leak decision ids, timestamps, or user ids into the prompt", async () => {
    const llm = reply({ choice: "redis", confidence: 0.8 });
    const p = new SonnetPredictor(llm);
    await p.predict(
      baseInput({ proposed: "redis" }),
      evidence({
        rules: [rule({ id: "rule-1", sourceDecisionIds: ["dec-SRC-PRIVATE-99"] })],
        similar: [pastDecision(0, { id: "dec-PAST-PRIVATE-42" })],
      }),
    );
    const user = (llm.complete.mock.calls[0]![0] as CompleteArgs).user;
    expect(user).not.toContain("dec-SRC-PRIVATE-99");
    expect(user).not.toContain("dec-PAST-PRIVATE-42");
    expect(user).not.toContain("user-private-7f3a");
    expect(user).not.toContain("2026-01-10T08:00:00.000Z");
    expect(user).not.toContain("lastSeen");
  });
});

describe("choicesMatch", () => {
  it("matches equal strings after normalization", () => {
    expect(choicesMatch("redis", "redis")).toBe(true);
    expect(choicesMatch("Redis!", "  redis  ")).toBe(true);
  });

  it("matches when one contains the other (both at least 3 characters)", () => {
    expect(choicesMatch("in-memory", "in-memory cache")).toBe(true);
    expect(choicesMatch("redis server", "redis")).toBe(true);
    expect(choicesMatch("re", "redis")).toBe(false); // too short for containment
  });

  it("matches affirmations with each other", () => {
    expect(choicesMatch("yes", "ok")).toBe(true);
    expect(choicesMatch("accept", "proceed")).toBe(true);
    expect(choicesMatch("y", "yeah")).toBe(true);
  });

  it("does not match a predicted 'no' against a negation-led sentence (negation matching was removed)", () => {
    expect(choicesMatch("no", "No, use redis")).toBe(false);
  });

  it("does not treat words that merely start with a negation as negations", () => {
    expect(choicesMatch("no", "nothing to change here")).toBe(false);
    expect(choicesMatch("no", "notably the cache")).toBe(false);
  });

  it("empty or punctuation-only strings never match", () => {
    expect(choicesMatch("", "redis")).toBe(false);
    expect(choicesMatch("redis", "")).toBe(false);
    expect(choicesMatch("   ", "   ")).toBe(false);
    expect(choicesMatch("!!!", "redis")).toBe(false);
    expect(choicesMatch("", "")).toBe(false);
  });

  it("unrelated strings do not match", () => {
    expect(choicesMatch("redis", "postgres")).toBe(false);
    expect(choicesMatch("yes", "redis")).toBe(false);
    expect(choicesMatch("no", "redis")).toBe(false);
    expect(choicesMatch("no", "yes sure")).toBe(false);
  });
});

describe("SonnetPredictor rethrow option", () => {
  const d = { type: "scope" as const, context: { stack: [], phase: "unknown" as const }, options: ["a", "b"] };
  const failing = { complete: async () => { throw new Error("boom"); } };

  it("returns the fallback by default when the LLM throws", async () => {
    const r = await new SonnetPredictor(failing).predict(d, { rules: [], similar: [] });
    expect(r.rawConfidence).toBe(0);
  });

  it("rethrows when rethrow is set", async () => {
    await expect(new SonnetPredictor(failing, { rethrow: true }).predict(d, { rules: [], similar: [] })).rejects.toThrow("boom");
  });
});
