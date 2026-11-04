import { describe, it, expect, vi } from "vitest";
import { DoneCheckDetector, selectActiveRules, type DoneCheckInput } from "../src/engine/doneCheck.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";
import type { Rule } from "../src/shared/schema.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

/** Fake LLM. A string reply resolves with that text; a function overrides the whole behavior. */
function fakeLlm(reply: string | ((args: CompleteArgs) => Promise<string>) = "{}") {
  const impl = typeof reply === "string" ? async (_args: CompleteArgs) => reply : reply;
  const complete = vi.fn(impl);
  const llm = { complete } as unknown as LlmClient;
  return { llm, complete };
}

const OK = (p: number, extra: Record<string, unknown> = {}) => JSON.stringify({ p_object: p, ruleIds: [], ...extra });

function input(over: Partial<DoneCheckInput> = {}): DoneCheckInput {
  return {
    goal: "Add a cache layer",
    redirections: [],
    agentSummary: "Cache layer is done.",
    toolResults: [],
    context: { repo: "acme/api", stack: ["node", "ts"], phase: "production" },
    ...over,
  };
}

function rule(over: Partial<Rule> & { id: string }): Rule {
  return {
    text: "rule text",
    decisionType: "library_choice",
    scope: { kind: "global" },
    timesSeen: 1,
    strength: "strong",
    lastSeen: "2026-01-01T00:00:00.000Z",
    sourceDecisionIds: [],
    confirmedByUser: true,
    active: true,
    ...over,
  };
}

async function scoreWith(reply: string, over: Partial<DoneCheckInput> = {}, rules: Rule[] = []) {
  const { llm } = fakeLlm(reply);
  return new DoneCheckDetector(llm).score(input(over), { rules });
}

async function promptFor(over: Partial<DoneCheckInput> = {}, rules: Rule[] = []): Promise<string> {
  const { llm, complete } = fakeLlm(OK(0.2));
  await new DoneCheckDetector(llm).score(input(over), { rules });
  expect(complete).toHaveBeenCalledTimes(1);
  return complete.mock.calls[0]![0].user;
}

/** Value of the first prompt line that starts with `prefix`, with the prefix removed. */
function valueOf(p: string, prefix: string): string {
  const line = p.split("\n").find((l) => l.startsWith(prefix));
  if (line === undefined) throw new Error(`no prompt line starting with ${JSON.stringify(prefix)}`);
  return line.slice(prefix.length);
}

describe("DoneCheckDetector: parsing", () => {
  it("parses p_object, objection and ruleIds", async () => {
    const rules = [rule({ id: "rule-a" }), rule({ id: "rule-b" })];
    const s = await scoreWith(
      JSON.stringify({ p_object: 0.42, objection: "Tests were never run.", ruleIds: ["rule-a"] }),
      {},
      rules,
    );
    expect(s.pObject).toBe(0.42);
    expect(s.objection).toBe("Tests were never run.");
    expect(s.ruleIds).toEqual(["rule-a"]);
  });

  it("omits objection when it is absent or blank", async () => {
    const absent = await scoreWith(JSON.stringify({ p_object: 0.3 }));
    expect(absent).not.toHaveProperty("objection");
    const blank = await scoreWith(JSON.stringify({ p_object: 0.3, objection: "   " }));
    expect(blank).not.toHaveProperty("objection");
  });

  it.each([
    ["above 1", 1.7, 1],
    ["below 0", -0.3, 0],
    ["exactly 0", 0, 0],
    ["exactly 1", 1, 1],
    ["mid-range", 0.55, 0.55],
  ])("clamps p_object %s", async (_label, raw, expected) => {
    const s = await scoreWith(OK(raw));
    expect(s.pObject).toBe(expected);
  });

  it("accepts a numeric string for p_object", async () => {
    expect((await scoreWith(OK("0.6" as unknown as number))).pObject).toBe(0.6);
    expect((await scoreWith(OK(" 0.25 " as unknown as number))).pObject).toBe(0.25);
  });

  it("treats a blank string p_object as unparsable and falls back to baseRate", async () => {
    const s = await scoreWith(OK("   " as unknown as number), { baseRate: 0.3 });
    expect(s.pObject).toBe(0.3);
    expect(s.ruleIds).toEqual([]);
  });

  it("treats a blank string p_object as unparsable and falls back to 0.1 without baseRate", async () => {
    const s = await scoreWith(OK("" as unknown as number));
    expect(s.pObject).toBe(0.1);
  });

  it("parses JSON wrapped in a code fence", async () => {
    const s = await scoreWith('```json\n{"p_object": 0.7, "ruleIds": []}\n```');
    expect(s.pObject).toBe(0.7);
  });

  it("filters ruleIds to the supplied rules and keeps the response order", async () => {
    const rules = [rule({ id: "rule-a" }), rule({ id: "rule-b" })];
    const s = await scoreWith(
      JSON.stringify({ p_object: 0.5, ruleIds: ["rule-b", "ghost", "rule-a", 7] }),
      {},
      rules,
    );
    expect(s.ruleIds).toEqual(["rule-b", "rule-a"]);
  });

  it("redacts and single-lines the objection, capped at 160 chars", async () => {
    const s = await scoreWith(
      JSON.stringify({
        p_object: 0.5,
        objection: `Line one\nmail dev@example.com about it. ${"word ".repeat(60)}`,
      }),
    );
    expect(s.objection).toBeDefined();
    expect(s.objection!.length).toBeLessThanOrEqual(160);
    expect(s.objection!.endsWith("…")).toBe(true);
    expect(s.objection).not.toMatch(/[\r\n\t]/);
    expect(s.objection).not.toContain("dev@example.com");
    expect(s.objection).toContain("[email]");
  });
});

describe("DoneCheckDetector: fallback on unparsable output", () => {
  it.each([
    ["an in-range baseRate", 0.37, 0.37],
    ["a baseRate above 1 (clamped)", 1.8, 1],
    ["a baseRate below 0 (clamped)", -0.4, 0],
  ])("uses %s", async (_label, baseRate, expected) => {
    const s = await scoreWith("this is not json", { baseRate });
    expect(s.pObject).toBe(expected);
    expect(s.ruleIds).toEqual([]);
    expect(s).not.toHaveProperty("objection");
  });

  it("uses 0.1 when there is no baseRate", async () => {
    const s = await scoreWith("this is not json");
    expect(s.pObject).toBe(0.1);
  });

  it("falls back for a JSON object without p_object, and for a top-level array", async () => {
    expect((await scoreWith("{}")).pObject).toBe(0.1);
    expect((await scoreWith("[0.5]")).pObject).toBe(0.1);
    expect((await scoreWith('{"p_object": "high"}')).pObject).toBe(0.1);
  });

  it("falls back when the LLM call throws and rethrow is off", async () => {
    const { llm } = fakeLlm(async () => {
      throw new Error("upstream 500");
    });
    const s = await new DoneCheckDetector(llm).score(input({ baseRate: 0.2 }), { rules: [] });
    expect(s.pObject).toBe(0.2);
  });
});

describe("DoneCheckDetector: rethrow semantics", () => {
  it("rethrows LLM errors when rethrow is enabled", async () => {
    const { llm } = fakeLlm(async () => {
      throw new Error("upstream 500");
    });
    await expect(new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] })).rejects.toThrow(
      "upstream 500",
    );
  });

  it("throws on unparsable output when rethrow is enabled", async () => {
    const { llm } = fakeLlm("this is not json");
    await expect(new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] })).rejects.toThrow(
      "done check: unparsable model response",
    );
  });

  it("throws when p_object is missing and rethrow is enabled", async () => {
    const { llm } = fakeLlm("{}");
    await expect(new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] })).rejects.toThrow(
      "done check: unparsable model response",
    );
  });

  it("returns a normal score on good output when rethrow is enabled", async () => {
    const { llm } = fakeLlm(OK(0.4));
    const s = await new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] });
    expect(s.pObject).toBe(0.4);
  });
});

describe("DoneCheckDetector: prompt contents", () => {
  it("sends the system prompt and the Sonnet model", async () => {
    const { llm, complete } = fakeLlm(OK(0.2));
    await new DoneCheckDetector(llm).score(input(), { rules: [] });
    const args = complete.mock.calls[0]![0];
    expect(args.model).toBe(MODELS.sonnet);
    expect(args.system).toContain("OBJECT");
    expect(args.maxTokens).toBe(500);
  });

  it("includes the goal and the agent's final summary", async () => {
    const p = await promptFor({ goal: "Migrate billing to v2", agentSummary: "Billing migration is complete." });
    expect(p).toContain("Session goal: Migrate billing to v2");
    expect(p).toContain("Agent's final summary / done claim: Billing migration is complete.");
  });

  it("includes repo, stack and phase", async () => {
    const p = await promptFor();
    expect(p).toContain("Repo: acme/api; stack: node, ts; phase: production");
    const bare = await promptFor({ context: { stack: [], phase: "unknown" } });
    expect(bare).toContain("Repo: unknown; stack: unknown; phase: unknown");
  });

  it("includes at most the last 3 redirections", async () => {
    const p = await promptFor({
      redirections: ["ZERO-REDIR", "ONE-REDIR", "TWO-REDIR", "THREE-REDIR", "FOUR-REDIR"],
    });
    expect(p).toContain("Redirections the user already gave this session:");
    expect(p).not.toContain("ZERO-REDIR");
    expect(p).not.toContain("ONE-REDIR");
    expect(p).toContain("- TWO-REDIR");
    expect(p).toContain("- THREE-REDIR");
    expect(p).toContain("- FOUR-REDIR");
  });

  it("marks the last 3 tool results OK or ERROR, oldest first", async () => {
    const p = await promptFor({
      toolResults: [
        { ok: true, snippet: "R-OLD" },
        { ok: true, snippet: "R-A" },
        { ok: false, snippet: "R-B" },
        { ok: true, snippet: "R-C" },
      ],
    });
    expect(p).toContain("Last tool results (oldest first):");
    expect(p).not.toContain("R-OLD");
    expect(p).toContain("- OK: R-A");
    expect(p).toContain("- ERROR: R-B");
    expect(p).toContain("- OK: R-C");
    expect(p.indexOf("R-A")).toBeLessThan(p.indexOf("R-B"));
    expect(p.indexOf("R-B")).toBeLessThan(p.indexOf("R-C"));
  });

  it("includes at most 8 rules as id, strength and text only", async () => {
    const rules = Array.from({ length: 10 }, (_, i) =>
      rule({
        id: `rule-${String(i).padStart(2, "0")}`,
        text: `Rule body ${String(i).padStart(2, "0")}`,
        strength: "weak",
        timesSeen: 42,
        scope: { kind: "repo", repo: "scoped-repo-name" },
        conditions: ["cond-marker-ZZZ"],
        sourceDecisionIds: ["dec-SRC-777"],
        lastSeen: "2025-05-05T00:00:00.000Z",
      }),
    );
    const p = await promptFor({}, rules);
    expect(p).toContain("User rules:");
    for (let i = 0; i < 8; i++) {
      expect(p).toContain(`- [rule-${String(i).padStart(2, "0")}] (weak) Rule body ${String(i).padStart(2, "0")}`);
    }
    expect(p).not.toContain("rule-08");
    expect(p).not.toContain("rule-09");
    expect(p).not.toContain("scoped-repo-name");
    expect(p).not.toContain("cond-marker-ZZZ");
    expect(p).not.toContain("dec-SRC-777");
    expect(p).not.toContain("timesSeen");
    expect(p).not.toMatch(/2025-05-05/);
  });

  it("caps each rule text at 120 chars", async () => {
    const p = await promptFor({}, [rule({ id: "rule-long", text: "alpha ".repeat(60) })]);
    const value = valueOf(p, "- [rule-long] (strong) ");
    expect(value.length).toBeLessThanOrEqual(120);
    expect(value.endsWith("…")).toBe(true);
  });

  it("includes the base-rate sentence only when baseRate is given", async () => {
    const withRate = await promptFor({ baseRate: 0.37 });
    expect(withRate).toContain("Historically about 37% of this user's completions draw an objection to the result");
    const without = await promptFor();
    expect(without).not.toContain("Historically");
  });

  it("clamps the base-rate percentage to 0..100", async () => {
    const p = await promptFor({ baseRate: 1.5 });
    expect(p).toContain("Historically about 100%");
  });

  it("caps long fields to their limits", async () => {
    const p = await promptFor(
      {
        goal: "goal ".repeat(100),
        redirections: ["redir ".repeat(60)],
        agentSummary: "summary ".repeat(100),
        toolResults: [{ ok: true, snippet: "snip ".repeat(100) }],
      },
      [rule({ id: "rule-cap", text: "rule ".repeat(100) })],
    );
    expect(valueOf(p, "Session goal: ").length).toBeLessThanOrEqual(200);
    expect(valueOf(p, "Agent's final summary / done claim: ").length).toBeLessThanOrEqual(400);
    const redirLine = p.split("\n").find((l) => l.startsWith("- redir"));
    expect(redirLine).toBeDefined();
    expect(redirLine!.slice(2).length).toBeLessThanOrEqual(80);
    expect(valueOf(p, "- OK: ").length).toBeLessThanOrEqual(160);
    expect(valueOf(p, "- [rule-cap] (strong) ").length).toBeLessThanOrEqual(120);
  });

  it("redacts secrets and emails in every free-text field", async () => {
    const p = await promptFor(
      {
        goal: "Deploy with sk-live0123456789ABCDEF for dev@example.com",
        redirections: ["Use key sk-live0123456789ABCDEF for ops@example.com"],
        agentSummary: "Pushed using sk-live0123456789ABCDEF, mail ops@example.com, file /home/test/proj-alpha/.env",
        toolResults: [{ ok: false, snippet: "auth failed for dev@example.com with sk-live0123456789ABCDEF" }],
      },
      [rule({ id: "rule-x", text: "Never send mail to ops@example.com or use sk-live0123456789ABCDEF" })],
    );
    expect(p).not.toContain("sk-live0123456789ABCDEF");
    expect(p).not.toContain("dev@example.com");
    expect(p).not.toContain("ops@example.com");
    expect(p).not.toContain("/home/test");
    expect(p).toContain("[key]");
    expect(p).toContain("[email]");
  });

  it("redacts secrets and emails in the repo and stack context fields", async () => {
    const p = await promptFor({
      context: { repo: "ops@example.com", stack: ["sk-live0123456789ABCDEF"], phase: "production" },
    });
    expect(p).not.toContain("ops@example.com");
    expect(p).not.toContain("sk-live0123456789ABCDEF");
  });

  it("contains no timestamps, rule metadata or source decision ids", async () => {
    const p = await promptFor({ goal: "Add a cache layer" }, [
      rule({
        id: "rule-m",
        lastSeen: "2025-05-05T00:00:00.000Z",
        sourceDecisionIds: ["dec-SRC-777"],
        timesSeen: 42,
        conditions: ["cond-marker-ZZZ"],
      }),
    ]);
    expect(p).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(p).not.toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(p).not.toContain("dec-SRC-777");
    expect(p).not.toContain("cond-marker-ZZZ");
    expect(p).not.toContain("timesSeen");
    expect(p).not.toContain("sourceDecisionIds");
  });
});

describe("selectActiveRules", () => {
  const ids = (rules: Rule[]): string[] => rules.map((r) => r.id);

  it("keeps only active rules, whatever their timesSeen", () => {
    const rules = [rule({ id: "on" }), rule({ id: "off", active: false, timesSeen: 50 })];
    expect(ids(selectActiveRules(rules))).toEqual(["on"]);
  });

  it("keeps rules of any decision type", () => {
    const rules = [
      rule({ id: "lib", decisionType: "library_choice", timesSeen: 3 }),
      rule({ id: "scope", decisionType: "scope", timesSeen: 2 }),
      rule({ id: "done", decisionType: "done_ness", timesSeen: 1 }),
    ];
    expect(ids(selectActiveRules(rules)).sort()).toEqual(["done", "lib", "scope"]);
  });

  it("keeps global rules and same-repo repo / repo_phase rules only", () => {
    const rules = [
      rule({ id: "global" }),
      rule({ id: "same-repo", scope: { kind: "repo", repo: "acme/api" } }),
      rule({ id: "same-repo-phase", scope: { kind: "repo_phase", repo: "acme/api", phase: "production" } }),
      rule({ id: "other-repo", scope: { kind: "repo", repo: "acme/web" } }),
      rule({ id: "other-repo-phase", scope: { kind: "repo_phase", repo: "acme/web", phase: "production" } }),
      rule({ id: "phase-only", scope: { kind: "phase", phase: "production" } }),
    ];
    expect(ids(selectActiveRules(rules, "acme/api")).sort()).toEqual(["global", "same-repo", "same-repo-phase"]);
    expect(ids(selectActiveRules(rules, "acme/other"))).toEqual(["global"]);
    expect(ids(selectActiveRules(rules))).toEqual(["global"]);
  });

  it("sorts by timesSeen desc with deterministic id tie-break, independent of input order", () => {
    const rules = [
      rule({ id: "c-low", timesSeen: 2 }),
      rule({ id: "b-tie", timesSeen: 4 }),
      rule({ id: "a-tie", timesSeen: 4 }),
      rule({ id: "top", timesSeen: 9 }),
    ];
    const expected = ["top", "a-tie", "b-tie", "c-low"];
    expect(ids(selectActiveRules(rules))).toEqual(expected);
    expect(ids(selectActiveRules([...rules].reverse()))).toEqual(expected);
  });

  it("caps the result at k (default 8)", () => {
    const rules = Array.from({ length: 10 }, (_, i) => rule({ id: `r-${i}`, timesSeen: i }));
    expect(selectActiveRules(rules)).toHaveLength(8);
    expect(ids(selectActiveRules(rules, undefined, 2))).toEqual(["r-9", "r-8"]);
  });
});
