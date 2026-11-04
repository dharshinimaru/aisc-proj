import { describe, it, expect, vi } from "vitest";
import { judgeSameIntent } from "../src/engine/judge.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

/** Fake LLM. `reply` is the text it resolves with; `impl` overrides the whole behavior. */
function fakeLlm(reply: unknown = '{"verdict":"same"}', impl?: (args: CompleteArgs) => Promise<unknown>) {
  const complete = vi.fn(impl ?? (async (_args: CompleteArgs) => reply as string));
  const llm = { complete } as unknown as LlmClient;
  return { llm, complete };
}

describe("judgeSameIntent: parses the verdict", () => {
  it("'same' when the model says same", async () => {
    const { llm } = fakeLlm('{"verdict":"same"}');
    expect(await judgeSameIntent(llm, "keep it simple", "simplify it")).toBe("same");
  });

  it("'different' when the model says different", async () => {
    const { llm } = fakeLlm('{"verdict":"different"}');
    expect(await judgeSameIntent(llm, "rename table", "use migration")).toBe("different");
  });

  it("reads JSON wrapped in a code fence", async () => {
    const { llm } = fakeLlm('```json\n{"verdict": "same"}\n```');
    expect(await judgeSameIntent(llm, "a", "b")).toBe("same");
  });

  it("reads JSON embedded in prose", async () => {
    const { llm } = fakeLlm('Sure. {"verdict": "different"} Hope that helps.');
    expect(await judgeSameIntent(llm, "a", "b")).toBe("different");
  });
});

describe("judgeSameIntent: anything else is 'error'", () => {
  it.each([
    ["plain prose", "maybe"],
    ["empty text", ""],
    ["a verdict outside the allowed set", '{"verdict":"maybe"}'],
    ["a verdict with the wrong case", '{"verdict":"SAME"}'],
    ["a non-string verdict", '{"verdict":true}'],
    ["a missing verdict key", '{"other":"same"}'],
    ["a JSON array", '["same"]'],
    ["JSON null", "null"],
    ["an empty object", "{}"],
    ["a partial, unclosed object", '{"verdict":"same"'],
  ])("%s -> error", async (_label, text) => {
    const { llm } = fakeLlm(text);
    expect(await judgeSameIntent(llm, "a", "b")).toBe("error");
  });

  it("an LLM that rejects -> error, without throwing", async () => {
    const { llm } = fakeLlm(undefined, async () => {
      throw new Error("rate limited");
    });
    await expect(judgeSameIntent(llm, "a", "b")).resolves.toBe("error");
  });

  it("an LLM that throws synchronously -> error, without throwing", async () => {
    const llm = {
      complete: () => {
        throw new Error("sync boom");
      },
    } as unknown as LlmClient;
    await expect(judgeSameIntent(llm, "a", "b")).resolves.toBe("error");
  });

  it("an LLM that resolves with a non-string -> error", async () => {
    const { llm } = fakeLlm(undefined, async () => undefined);
    expect(await judgeSameIntent(llm, "a", "b")).toBe("error");
  });
});

describe("judgeSameIntent: what is sent", () => {
  it("calls the Haiku model with a short output budget", async () => {
    const { llm, complete } = fakeLlm('{"verdict":"same"}');
    await judgeSameIntent(llm, "keep it simple", "simplify");
    const args = complete.mock.calls[0]![0] as CompleteArgs;
    expect(args.model).toBe(MODELS.haiku);
    expect(args.maxTokens).toBe(50);
  });

  it("sends only the two strings as the user payload", async () => {
    const { llm, complete } = fakeLlm('{"verdict":"same"}');
    await judgeSameIntent(llm, "keep it simple", "simplify it");
    const args = complete.mock.calls[0]![0] as CompleteArgs;
    expect(Object.keys(JSON.parse(args.user) as object).sort()).toEqual(["actual", "predicted"]);
    expect(JSON.parse(args.user)).toEqual({ predicted: "keep it simple", actual: "simplify it" });
  });

  it("does not put the two strings in the system prompt", async () => {
    const { llm, complete } = fakeLlm('{"verdict":"same"}');
    await judgeSameIntent(llm, "UNIQUE-PREDICTED-7731", "UNIQUE-ACTUAL-9042");
    const args = complete.mock.calls[0]![0] as CompleteArgs;
    expect(args.system).not.toContain("UNIQUE-PREDICTED-7731");
    expect(args.system).not.toContain("UNIQUE-ACTUAL-9042");
  });

  it("truncates each string to 200 characters", async () => {
    const { llm, complete } = fakeLlm('{"verdict":"same"}');
    await judgeSameIntent(llm, "p".repeat(300), "a".repeat(300));
    const payload = JSON.parse((complete.mock.calls[0]![0] as CompleteArgs).user) as { predicted: string; actual: string };
    expect(payload.predicted).toBe("p".repeat(200));
    expect(payload.actual).toBe("a".repeat(200));
  });
});

describe("judgeSameIntent: never throws", () => {
  it.each(["", "{", "[[[", "null", "\u0000", "{\"verdict\":\"same\"}}}"])("returns a verdict for odd text %j", async (text) => {
    const { llm } = fakeLlm(text);
    const v = await judgeSameIntent(llm, "a", "b");
    expect(["same", "different", "error"]).toContain(v);
  });
});
