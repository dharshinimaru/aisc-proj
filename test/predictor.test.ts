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

  it("treats a choice that is not one of the options as unusable (fallback)", async () => {
    const p = new SonnetPredictor(reply({ choice: "postgres", confidence: 0.95, ruleIds: ["rule-1"] }));
    const out = await p.predict(baseInput(), evidence());
    expect(out).toEqual({ choice: "redis", rawConfidence: 0, ruleIds: [] });
  });

  it("fallback choice is the proposed text when there is one", async () => {
    const p = new SonnetPredictor(reply({ choice: "postgres", confidence: 0.95 }));
    const out = await p.predict(baseInput({ proposed: "in-memory cache" }), evidence());
    expect(out).toEqual({ choice: "in-memory cache", rawConfidence: 0, ruleIds: [] });
  });
});

describe("SonnetPredictor: accept/reject mapping with no options", () => {
  const acceptInput = () => baseInput({ options: [], proposed: "npm install zod" });

  it("maps accept to the proposed text", async () => {
    const p = new SonnetPredictor(reply({ choice: "accept", confidence: 0.9, ruleIds: [] }));
    const out = await p.predict(acceptInput(), evidence());
    expect(out.choice).toBe("npm install zod");
    expect(out.rawConfidence).toBe(0.9);
  });

  it("maps reject to 'no'", async () => {
    const p = new SonnetPredictor(reply({ choice: "reject", confidence: 0.7, ruleIds: [] }));
    const out = await p.predict(acceptInput(), evidence());
    expect(out.choice).toBe("no");
  });

  it("accepts synonyms like yes and ok, with trailing punctuation", async () => {
    const yes = new SonnetPredictor(reply({ choice: "Yes.", confidence: 0.5 }));
    expect((await yes.predict(acceptInput(), evidence())).choice).toBe("npm install zod");
    const ok = new SonnetPredictor(reply({ choice: "ok", confidence: 0.5 }));
    expect((await ok.predict(acceptInput(), evidence())).choice).toBe("npm install zod");
    const deny = new SonnetPredictor(reply({ choice: "deny", confidence: 0.5 }));
    expect((await deny.predict(acceptInput(), evidence())).choice).toBe("no");
  });

  it("an answer that is neither accept nor reject falls back", async () => {
    const p = new SonnetPredictor(reply({ choice: "maybe later", confidence: 0.9 }));
    const out = await p.predict(acceptInput(), evidence());
    expect(out).toEqual({ choice: "npm install zod", rawConfidence: 0, ruleIds: [] });
  });
});

describe("SonnetPredictor: free-text answers", () => {
  it("with no options and no proposed, returns the short free-text answer", async () => {
    const p = new SonnetPredictor(reply({ choice: "use vitest", confidence: 0.4 }));
    const out = await p.predict(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out.choice).toBe("use vitest");
  });

  it("truncates a long free-text answer to 80 characters", async () => {
    const p = new SonnetPredictor(reply({ choice: "word ".repeat(60), confidence: 0.4 }));
    const out = await p.predict(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out.choice.length).toBeLessThanOrEqual(80);
    expect(out.choice.endsWith("…")).toBe(true);
  });

  it("an empty choice falls back", async () => {
    const p = new SonnetPredictor(reply({ choice: "   ", confidence: 0.9 }));
    const out = await p.predict(baseInput({ options: [], proposed: undefined }), evidence());
    expect(out).toEqual({ choice: "unknown", rawConfidence: 0, ruleIds: [] });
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

  it("a missing choice returns the fallback", async () => {
    const p = new SonnetPredictor(reply({ confidence: 0.9, ruleIds: ["rule-1"] }));
    expect(await p.predict(baseInput(), evidence())).toEqual(fallbackOut);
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

  it("matches a predicted 'no' or 'reject' against a negation-start sentence", () => {
    expect(choicesMatch("no", "No, use redis instead")).toBe(true);
    expect(choicesMatch("reject", "Nope, not that")).toBe(true);
    expect(choicesMatch("no", "stop, revert that")).toBe(true);
    expect(choicesMatch("no", "wait, undo the install")).toBe(true);
    expect(choicesMatch("reject", "revert")).toBe(true);
    expect(choicesMatch("Stop using lodash", "no")).toBe(true);
  });

  // Known-failing candidate: normalize() turns "don't" into "don t", which NEGATE_START's "dont"
  // alternative cannot match, even though decisions.ts treats "don't" as a correction start.
  it("matches a predicted 'no' against a sentence starting with \"don't\"", () => {
    expect(choicesMatch("no", "Don't use redis")).toBe(true);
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
