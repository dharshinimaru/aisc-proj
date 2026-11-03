import { describe, it, expect } from "vitest";
import {
  sliceTurns,
  looksLikeCorrection,
  stripCode,
  MAX_USER_CHARS,
  MAX_AGENT_CHARS,
} from "../../src/ingest/privacy/slice.js";
import type { TranscriptTurn } from "../../src/ingest/privacy/types.js";

const user = (index: number, text: string): TranscriptTurn => ({ index, role: "user", text });
const asst = (index: number, text: string, extra: Partial<TranscriptTurn> = {}): TranscriptTurn => ({
  index,
  role: "assistant",
  text,
  ...extra,
});
const bash = (index: number, command: string, text = ""): TranscriptTurn => ({
  index,
  role: "assistant",
  text,
  toolUse: { name: "Bash", input: { command } },
});
const toolResult = (index: number, text: string): TranscriptTurn => ({ index, role: "tool_result", text });

describe("sliceTurns: user turns", () => {
  it("keeps user turns as user_message", () => {
    const out = sliceTurns([user(0, "Add a login page")]);
    expect(out).toEqual([{ index: 0, kind: "user_message", text: "Add a login page" }]);
  });

  it("drops tool_result turns, including big file contents", () => {
    const big = "const x = 1;\n".repeat(5000);
    const out = sliceTurns([toolResult(0, big), toolResult(1, "ok")]);
    expect(out).toEqual([]);
  });

  it("drops assistant narration that is neither a question nor precedes a correction", () => {
    const out = sliceTurns([user(0, "Add tests"), asst(1, "I'll look at the test folder now."), user(2, "thanks")]);
    expect(out.map((o) => o.kind)).toEqual(["user_message", "user_message"]);
  });

  it("drops assistant tool use that is not followed by a correction", () => {
    const out = sliceTurns([user(0, "Install deps"), bash(1, "npm install"), toolResult(2, "added 10 packages"), user(3, "great")]);
    expect(out.map((o) => o.index)).toEqual([0, 3]);
  });
});

describe("sliceTurns: agent questions", () => {
  it("keeps an assistant turn flagged isQuestion as agent_question", () => {
    const out = sliceTurns([asst(0, "Which region should I deploy to", { isQuestion: true })]);
    expect(out).toEqual([{ index: 0, kind: "agent_question", text: "Which region should I deploy to" }]);
  });

  it("keeps an AskUserQuestion tool use as agent_question", () => {
    const out = sliceTurns([{ index: 0, role: "assistant", text: "", toolUse: { name: "AskUserQuestion", input: {} } }]);
    expect(out).toEqual([{ index: 0, kind: "agent_question", text: "AskUserQuestion" }]);
  });

  it("detects a trailing question mark", () => {
    const out = sliceTurns([asst(0, "Should I use postgres or sqlite?")]);
    expect(out.map((o) => o.kind)).toEqual(["agent_question"]);
  });

  it.each([
    ["closing paren", "Do you want the (recommended) option?)"],
    ["closing bold", "Ready to ship?**"],
    ["closing quote", 'Did you mean "main"?"'],
  ])("detects a trailing '?' followed by punctuation (%s)", (_name, text) => {
    const out = sliceTurns([asst(0, text)]);
    expect(out.map((o) => o.kind)).toEqual(["agent_question"]);
  });

  it("does not treat a question mid-text (not on the last line) as a question", () => {
    const out = sliceTurns([asst(0, "Should I use pg?\nI will proceed with the migration.")]);
    expect(out).toEqual([]);
  });

  it("emits a question that precedes a correction exactly once, as agent_question", () => {
    const out = sliceTurns([asst(0, "Should I use redis?"), user(1, "No, use pg")]);
    expect(out).toEqual([
      { index: 0, kind: "agent_question", text: "Should I use redis?" },
      { index: 1, kind: "user_message", text: "No, use pg" },
    ]);
  });
});

describe("sliceTurns: action before correction", () => {
  it("emits a Bash action one-liner before a correction, skipping tool_result turns", () => {
    const out = sliceTurns([
      user(0, "Add caching"),
      bash(1, "npm install redis"),
      toolResult(2, "added 1 package in 2s"),
      user(3, "No, use pg"),
    ]);
    expect(out).toContainEqual({ index: 1, kind: "agent_action_before_correction", text: "Bash: ran npm install redis" });
  });

  it("emits an Edit action one-liner using the file path only", () => {
    const out = sliceTurns([
      { index: 0, role: "assistant", text: "", toolUse: { name: "Edit", input: { file_path: "src/a.ts" } } },
      toolResult(1, "edited"),
      user(2, "revert that"),
    ]);
    expect(out).toContainEqual({ index: 0, kind: "agent_action_before_correction", text: "Edit src/a.ts" });
  });

  it("emits nothing when a user turn sits between the assistant action and the correction", () => {
    const out = sliceTurns([bash(0, "npm install redis"), user(1, "ok thanks"), user(2, "No, use pg")]);
    expect(out.find((o) => o.kind === "agent_action_before_correction")).toBeUndefined();
  });

  it("falls back to the assistant text (collapsed, <=200 chars) when there is no tool use", () => {
    const out = sliceTurns([asst(0, "I will use redis\n\n for caching."), user(1, "No, use pg")]);
    expect(out).toContainEqual({
      index: 0,
      kind: "agent_action_before_correction",
      text: "I will use redis for caching.",
    });
  });
});

describe("looksLikeCorrection", () => {
  it.each([
    "No, use pg",
    "don't use redis",
    "actually use pg",
    "stop",
    "revert that",
    "that's not what I asked",
    "I said use pg",
  ])("flags %j as a correction", (text) => {
    expect(looksLikeCorrection(text)).toBe(true);
  });

  it.each(["no problem", "nothing to add", "don't forget tests", "looks good", "stop by later"])(
    "does not flag %j",
    (text) => {
      expect(looksLikeCorrection(text)).toBe(false);
    },
  );

  it("flags 'instead' within the first 300 chars", () => {
    expect(looksLikeCorrection("instead, use pg")).toBe(true);
  });

  it("does not flag 'instead' after char 300", () => {
    const text = "word ".repeat(70) + "instead";
    expect(text.indexOf("instead")).toBeGreaterThan(300);
    expect(looksLikeCorrection(text)).toBe(false);
  });
});

describe("code blocks", () => {
  it("replaces a fenced code block with [code omitted]", () => {
    const out = sliceTurns([user(0, "Here:\n```ts\nconst secret = 1\n```\nplease fix")]);
    expect(out[0]!.text).toBe("Here:\n[code omitted]\nplease fix");
    expect(out[0]!.text).not.toContain("const secret");
  });

  it("replaces an unterminated fence through end of text", () => {
    const out = sliceTurns([user(0, "Look:\n```\nfoo bar baz")]);
    expect(out[0]!.text).toContain("[code omitted]");
    expect(out[0]!.text).not.toContain("foo bar baz");
  });

  it("replaces inline triple-backtick spans", () => {
    const out = sliceTurns([user(0, "use ```x = 1``` here")]);
    expect(out[0]!.text).toBe("use [code omitted] here");
  });

  it("stripCode leaves text without fences unchanged", () => {
    expect(stripCode("plain `single` tick")).toBe("plain `single` tick");
  });
});

describe("redaction", () => {
  it("redacts AWS keys and emails in user text", () => {
    const out = sliceTurns([user(0, "my key is AKIAIOSFODNN7EXAMPLE and email bob@example.com")]);
    const text = out[0]!.text;
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).not.toContain("bob@example.com");
    expect(text).toContain("[REDACTED:aws_key]");
    expect(text).toContain("[REDACTED:email]");
  });

  it("redacts secrets inside a Bash description", () => {
    const out = sliceTurns([
      {
        index: 0,
        role: "assistant",
        text: "",
        toolUse: { name: "Bash", input: { description: "set email bob@example.com key AKIAIOSFODNN7EXAMPLE", command: "x" } },
      },
      user(1, "No, use pg"),
    ]);
    const action = out.find((o) => o.index === 0)!;
    expect(action.kind).toBe("agent_action_before_correction");
    expect(action.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(action.text).not.toContain("bob@example.com");
    expect(action.text).toContain("[REDACTED:aws_key]");
    expect(action.text).toContain("[REDACTED:email]");
  });

  it("never emits a raw Bash command", () => {
    const out = sliceTurns([bash(0, "mysql -pHunter2Pass -e 'select * from users'"), user(1, "No, use pg")]);
    const json = JSON.stringify(out);
    expect(json).not.toContain("Hunter2Pass");
    expect(json).not.toContain("select * from users");
  });

  it("emits only path-like targets for non-Bash tools", () => {
    const out = sliceTurns([
      { index: 0, role: "assistant", text: "", toolUse: { name: "Grep", input: { pattern: "PAT_SENTINEL", query: "Q_SENTINEL", description: "D_SENTINEL" } } },
      user(1, "No, stop"),
    ]);
    expect(out.find((o) => o.index === 0)!.text).toBe("Grep");
  });
});

describe("truncation", () => {
  it(`caps user messages at ${MAX_USER_CHARS} chars`, () => {
    const out = sliceTurns([user(0, "word ".repeat(600))]);
    expect(out[0]!.text.length).toBe(MAX_USER_CHARS);
  });

  it(`caps agent questions at ${MAX_AGENT_CHARS} chars`, () => {
    const out = sliceTurns([asst(0, "word ".repeat(200) + "?")]);
    expect(out[0]!.kind).toBe("agent_question");
    expect(out[0]!.text.length).toBe(MAX_AGENT_CHARS);
  });

  it(`caps agent actions at ${MAX_AGENT_CHARS} chars`, () => {
    const out = sliceTurns([asst(0, "word ".repeat(200)), user(1, "No, use pg")]);
    expect(out[0]!.text.length).toBeLessThanOrEqual(MAX_AGENT_CHARS);
  });
});

describe("ordering, uniqueness, empty input", () => {
  it("sorts unsorted input by index", () => {
    const out = sliceTurns([user(5, "five"), user(1, "one"), user(3, "three")]);
    expect(out.map((o) => o.index)).toEqual([1, 3, 5]);
  });

  it("emits no duplicate indexes", () => {
    const out = sliceTurns([
      asst(0, "Should I use redis?"),
      bash(1, "npm install redis"),
      user(2, "No, use pg"),
      asst(3, "Shall I go on?", { isQuestion: true }),
      user(4, "stop"),
    ]);
    const indexes = out.map((o) => o.index);
    expect(new Set(indexes).size).toBe(indexes.length);
  });

  it("returns [] for empty input", () => {
    expect(sliceTurns([])).toEqual([]);
  });

  it("does not mutate the input array", () => {
    const input = [user(3, "b"), user(1, "a")];
    const snapshot = JSON.parse(JSON.stringify(input));
    sliceTurns(input);
    expect(input).toEqual(snapshot);
  });
});

describe("privacy: Edit/Write payloads never leave the slice", () => {
  it("does not emit Edit old_string/new_string contents", () => {
    const out = sliceTurns([
      {
        index: 0,
        role: "assistant",
        text: "",
        toolUse: {
          name: "Edit",
          input: { file_path: "src/a.ts", old_string: "OLDPAYLOAD_XYZ", new_string: "NEWPAYLOAD_XYZ" },
        },
      },
      toolResult(1, "edited"),
      user(2, "No, use pg"),
    ]);
    expect(out).toContainEqual({ index: 0, kind: "agent_action_before_correction", text: "Edit src/a.ts" });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("OLDPAYLOAD_XYZ");
    expect(serialized).not.toContain("NEWPAYLOAD_XYZ");
  });

  it("does not emit Write content", () => {
    const out = sliceTurns([
      {
        index: 0,
        role: "assistant",
        text: "",
        toolUse: { name: "Write", input: { file_path: "src/b.ts", content: "WRITEPAYLOAD_ABC" } },
      },
      user(1, "revert that"),
    ]);
    expect(out).toContainEqual({ index: 0, kind: "agent_action_before_correction", text: "Write src/b.ts" });
    expect(JSON.stringify(out)).not.toContain("WRITEPAYLOAD_ABC");
  });

  it("does not emit Edit payloads when the edit is a question-turn body", () => {
    const out = sliceTurns([
      {
        index: 0,
        role: "assistant",
        text: "",
        isQuestion: true,
        toolUse: { name: "Edit", input: { file_path: "src/c.ts", new_string: "QPAYLOAD_DEF" } },
      },
    ]);
    expect(JSON.stringify(out)).not.toContain("QPAYLOAD_DEF");
  });
});

describe("code removal beyond fences (B4)", () => {
  it("removes indented code blocks", () => {
    const out = sliceTurns([
      user(0, "fix this:\n    def charge(card):\n        api.post(card, secret_sauce)\n        return 42"),
    ]);
    expect(out[0]!.text).not.toContain("secret_sauce");
    expect(out[0]!.text).toContain("fix this");
  });

  it("removes code-like inline backtick spans but keeps short identifiers", () => {
    const out = sliceTurns([
      user(0, "use `redis` in `src/a.ts` not `const x = api.call(secret_sauce)` or `aVeryLongInlineIdentifierName`"),
    ]);
    const t = out[0]!.text;
    expect(t).toContain("`redis`");
    expect(t).toContain("`src/a.ts`");
    expect(t).not.toContain("secret_sauce");
    expect(t).not.toContain("aVeryLongInlineIdentifierName");
    expect(t).toContain("[code omitted]");
  });
});

describe("malformed input (N3)", () => {
  it("never throws and skips junk", () => {
    const bad = [
      null,
      undefined,
      7,
      { index: 0, role: "user", text: 5 },
      { index: 1, role: "user", text: null },
      { index: 2, role: "assistant" },
      { index: 3, role: "assistant", text: 9, toolUse: { name: "Bash", input: { command: 5 } } },
      { index: 4, role: "user" },
      { index: 5, role: "user", text: "No, stop" },
      {},
    ] as unknown as TranscriptTurn[];
    expect(() => sliceTurns(bad)).not.toThrow();
    expect(sliceTurns(bad).some((s) => s.text === "No, stop")).toBe(true);
    expect(() => sliceTurns(null as unknown as TranscriptTurn[])).not.toThrow();
    expect(() => looksLikeCorrection(5 as unknown as string)).not.toThrow();
  });
});

describe("sliceTurns: permission rejects as corrections", () => {
  const rejectTurn = (index: number): TranscriptTurn => ({ index, role: "tool_result", text: "", permissionReject: true });
  const bashRun = (index: number): TranscriptTurn => ({
    index,
    role: "assistant",
    text: "",
    toolUse: { name: "Bash", input: { description: "run the migration" } },
  });

  it("emits the action before a rejected tool result", () => {
    const out = sliceTurns([user(0, "migrate"), bashRun(1), rejectTurn(2)]);
    expect(out.map((o) => o.kind)).toEqual(["user_message", "agent_action_before_correction"]);
    expect(out[1]!.text).toBe("Bash: run the migration");
  });

  it("does not emit on accept", () => {
    const out = sliceTurns([user(0, "migrate"), bashRun(1), toolResult(2, "")]);
    expect(out.map((o) => o.kind)).toEqual(["user_message"]);
  });

  it("handles a reject with no preceding assistant turn", () => {
    expect(sliceTurns([rejectTurn(0)])).toEqual([]);
    expect(sliceTurns([user(0, "hi"), rejectTurn(1)]).map((o) => o.kind)).toEqual(["user_message"]);
  });

  it("never leaks reject content or source", () => {
    const t = { ...rejectTurn(2), text: "SENTINEL-REJECT-BODY", source: "SENTINEL-SRC" } as TranscriptTurn;
    expect(JSON.stringify(sliceTurns([bashRun(1), t]))).not.toMatch(/SENTINEL/);
  });

  it("keeps a rejected question as a single agent_question", () => {
    const out = sliceTurns([asst(0, "Which db?", { isQuestion: true, toolUse: { name: "AskUserQuestion" } }), rejectTurn(1)]);
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe("agent_question");
  });

  it("emits the action once when a reject is followed by a user correction", () => {
    const out = sliceTurns([bashRun(0), rejectTurn(1), user(2, "No, don't run that")]);
    expect(out.filter((o) => o.kind === "agent_action_before_correction")).toHaveLength(1);
  });
});

describe("sliceTurns: home-dir scrub and metadata", () => {
  const edit = (p: string): TranscriptTurn => ({ index: 0, role: "assistant", text: "", toolUse: { name: "Edit", input: { file_path: p } } });
  const actionText = (p: string) => sliceTurns([edit(p), user(1, "no, wrong file")])[0]!.text;

  it("scrubs macOS, Linux and Windows home prefixes", () => {
    expect(actionText("/Users/alice/proj/a.ts")).toBe("Edit ~/proj/a.ts");
    expect(actionText("/home/bob/x")).toBe("Edit ~/x");
    expect(actionText("C:\\Users\\carol\\proj\\a.ts")).toBe("Edit ~\\proj\\a.ts");
  });

  it("leaves paths outside home unchanged", () => {
    expect(actionText("/opt/app/a.ts")).toBe("Edit /opt/app/a.ts");
  });

  it("ignores cwd and repo", () => {
    const t = { ...edit("/opt/a.ts"), cwd: "~/secretproj", repo: "secretrepo" };
    expect(JSON.stringify(sliceTurns([t, user(1, "no, wrong")]))).not.toMatch(/secretproj|secretrepo/);
  });
});
