import { describe, expect, it } from "vitest";
import {
  adaptSessions,
  adaptTurns,
  type TrackATurn,
  type TrackAToolResult,
  type TrackAToolUse,
} from "../../src/ingest/privacy/adapter.js";
import { sliceTurns } from "../../src/ingest/privacy/slice.js";
import type { TranscriptTurn } from "../../src/ingest/privacy/types.js";

const SENTINEL = "SECRET-FILE-BODY";
const PERM_SENTINEL = "SECRET-PERMISSION-SOURCE";

function rec(partial: Partial<TrackATurn> = {}): TrackATurn {
  return {
    sessionId: "s1",
    uuid: "u-" + Math.random().toString(36).slice(2),
    timestamp: "2026-01-01T00:00:00.000Z",
    role: "user",
    text: "",
    toolUses: [],
    toolResults: [],
    isHuman: false,
    cwd: "/repo",
    repo: "repo",
    ...partial,
  };
}

function human(text: string, extra: Partial<TrackATurn> = {}): TrackATurn {
  return rec({ role: "user", text, isHuman: true, ...extra });
}

function assistant(text: string, toolUses: TrackAToolUse[] = [], extra: Partial<TrackATurn> = {}): TrackATurn {
  return rec({ role: "assistant", text, toolUses, ...extra });
}

function toolResultRecord(content: string): TrackATurn {
  const result: TrackAToolResult = {
    toolUseId: "tu-1",
    isError: false,
    content,
    permission: { decision: "accept", source: PERM_SENTINEL },
  };
  return rec({ role: "user", text: "", isHuman: false, toolResults: [result] });
}

describe("adaptTurns: user records", () => {
  it("maps a human user record to role user with text and timestamp", () => {
    const out = adaptTurns([human("add a cache layer")]);
    expect(out).toEqual([
      { index: 0, role: "user", text: "add a cache layer", cwd: "/repo", repo: "repo", timestamp: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("omits the timestamp key entirely when the source timestamp is empty", () => {
    const out = adaptTurns([human("hello", { timestamp: "" })]);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty("timestamp");
  });

  it("drops a non-human user record (system reminder text)", () => {
    const out = adaptTurns([
      rec({ role: "user", text: "<system-reminder>hook output</system-reminder>", isHuman: false }),
    ]);
    expect(out).toEqual([]);
  });

  it("maps a user record with toolResults to one tool_result turn with empty text and never leaks result content", () => {
    const out = adaptTurns([toolResultRecord(SENTINEL)]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ index: 0, role: "tool_result", text: "" });
    const json = JSON.stringify(out);
    expect(json).not.toContain(SENTINEL);
    expect(json).not.toContain(PERM_SENTINEL);
    expect(json).not.toContain("permission");
    expect(json).not.toContain("content");
  });

  it("drops a human user record whose text is only whitespace", () => {
    const out = adaptTurns([human("   \n\t  ")]);
    expect(out).toEqual([]);
  });
});

describe("adaptTurns: assistant records", () => {
  it("maps assistant text only with no toolUse and no isQuestion keys", () => {
    const out = adaptTurns([assistant("I will split the module.")]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ index: 0, role: "assistant", text: "I will split the module." });
    expect(out[0]).not.toHaveProperty("toolUse");
    expect(out[0]).not.toHaveProperty("isQuestion");
  });

  it("uses the LAST tool use when an assistant record has several", () => {
    const out = adaptTurns([
      assistant("", [
        { id: "1", name: "Read", input: { file_path: "/a.ts" } },
        { id: "2", name: "Edit", input: { file_path: "/b.ts" } },
        { id: "3", name: "Bash", input: { command: "npm test" } },
      ]),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.toolUse).toEqual({ name: "Bash", input: { command: "npm test" } });
    expect(out[0]!).not.toHaveProperty("isQuestion");
  });

  it("prefers AskUserQuestion over other tool uses and sets isQuestion", () => {
    const out = adaptTurns([
      assistant("", [
        { id: "1", name: "Bash", input: { command: "ls" } },
        {
          id: "2",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Which database?" }, { question: "Which ORM?" }] },
        },
        { id: "3", name: "Read", input: { file_path: "/x.ts" } },
      ]),
    ]);
    expect(out[0]!.toolUse?.name).toBe("AskUserQuestion");
    expect(out[0]!.isQuestion).toBe(true);
    expect(out[0]!.text).toBe("Which database?\nWhich ORM?");
  });

  it("preserves existing non-empty text on an AskUserQuestion turn", () => {
    const out = adaptTurns([
      assistant("Before I continue, one question.", [
        { id: "1", name: "AskUserQuestion", input: { questions: [{ question: "Which database?" }] } },
      ]),
    ]);
    expect(out[0]!.text).toBe("Before I continue, one question.");
    expect(out[0]!.isQuestion).toBe(true);
    expect(out[0]!.toolUse?.name).toBe("AskUserQuestion");
  });

  it("tolerates AskUserQuestion with no questions array", () => {
    expect(() =>
      adaptTurns([assistant("", [{ id: "1", name: "AskUserQuestion", input: { other: 1 } }])]),
    ).not.toThrow();
    const out = adaptTurns([assistant("", [{ id: "1", name: "AskUserQuestion", input: { other: 1 } }])]);
    expect(out).toHaveLength(1);
    expect(out[0]!.isQuestion).toBe(true);
    expect(out[0]!.text).toBe("");
  });

  it("tolerates AskUserQuestion with a non-object input", () => {
    for (const input of ["just a string", 42, null, ["array"]]) {
      expect(() =>
        adaptTurns([assistant("", [{ id: "1", name: "AskUserQuestion", input }])]),
      ).not.toThrow();
      const out = adaptTurns([assistant("", [{ id: "1", name: "AskUserQuestion", input }])]);
      expect(out).toHaveLength(1);
      expect(out[0]!.toolUse).toEqual({ name: "AskUserQuestion" });
      expect(out[0]!.isQuestion).toBe(true);
    }
  });

  it("keeps toolUse with name only when tool input is not an object", () => {
    for (const input of ["npm test", 7, null, ["a"]]) {
      const out = adaptTurns([assistant("", [{ id: "1", name: "Bash", input }])]);
      expect(out).toHaveLength(1);
      expect(out[0]!.toolUse).toEqual({ name: "Bash" });
      expect(out[0]!.toolUse).not.toHaveProperty("input");
    }
  });

  it("drops an assistant record with no text and no tool uses (thinking only)", () => {
    const out = adaptTurns([assistant("", []), assistant("   ", [])]);
    expect(out).toEqual([]);
  });
});

describe("adaptTurns: ordering and shape", () => {
  it("assigns sequential indexes over OUTPUT turns, after drops", () => {
    const out = adaptTurns([
      human("first"),
      rec({ role: "user", text: "<system-reminder>x</system-reminder>", isHuman: false }),
      assistant("", []),
      assistant("second", []),
      human("   "),
      toolResultRecord(SENTINEL),
      human("third"),
    ]);
    expect(out.map((t) => t.index)).toEqual([0, 1, 2, 3]);
    expect(out.map((t) => t.role)).toEqual(["user", "assistant", "tool_result", "user"]);
  });

  it("returns an empty array for empty input", () => {
    expect(adaptTurns([])).toEqual([]);
  });

  it("tolerates missing toolUses and toolResults arrays", () => {
    const humanNoArrays = { ...human("no arrays here") } as unknown as Record<string, unknown>;
    delete humanNoArrays.toolResults;
    delete humanNoArrays.toolUses;
    const assistantNoArrays = { ...assistant("reply") } as unknown as Record<string, unknown>;
    delete assistantNoArrays.toolUses;
    delete assistantNoArrays.toolResults;

    const out = adaptTurns([
      humanNoArrays as unknown as TrackATurn,
      assistantNoArrays as unknown as TrackATurn,
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ role: "user", text: "no arrays here" });
    expect(out[1]).toMatchObject({ role: "assistant", text: "reply" });
    expect(out[1]).not.toHaveProperty("toolUse");
  });

  it("does not mutate the input array or its records", () => {
    const input = [
      human("hi"),
      assistant("", [
        { id: "1", name: "Read", input: { file_path: "/a.ts" } },
        { id: "2", name: "AskUserQuestion", input: { questions: [{ question: "Q?" }] } },
      ]),
      toolResultRecord(SENTINEL),
    ];
    const snapshot = structuredClone(input);
    const frozenRef = input;
    adaptTurns(input);
    expect(input).toEqual(snapshot);
    expect(input).toBe(frozenRef);
    expect(input).toHaveLength(3);
  });
});

describe("adaptSessions", () => {
  it("groups by sessionId in first-seen order with interleaved sessions", () => {
    const turns = [
      human("s1 a", { sessionId: "s1" }),
      human("s2 a", { sessionId: "s2" }),
      assistant("s1 b", [], { sessionId: "s1" }),
      human("s2 b", { sessionId: "s2" }),
      human("s1 c", { sessionId: "s1" }),
    ];
    const grouped = adaptSessions(turns);
    expect([...grouped.keys()]).toEqual(["s1", "s2"]);

    const s1 = grouped.get("s1")!;
    const s2 = grouped.get("s2")!;
    expect(s1.map((t) => t.text)).toEqual(["s1 a", "s1 b", "s1 c"]);
    expect(s2.map((t) => t.text)).toEqual(["s2 a", "s2 b"]);
  });

  it("restarts indexes at 0 for each session", () => {
    const turns = [
      human("s1 a", { sessionId: "s1" }),
      human("s2 a", { sessionId: "s2" }),
      human("   ", { sessionId: "s2" }),
      human("s2 b", { sessionId: "s2" }),
      assistant("s1 b", [], { sessionId: "s1" }),
    ];
    const grouped = adaptSessions(turns);
    expect(grouped.get("s1")!.map((t) => t.index)).toEqual([0, 1]);
    expect(grouped.get("s2")!.map((t) => t.index)).toEqual([0, 1]);
  });
});

describe("integration: adaptTurns -> sliceTurns", () => {
  const session: TrackATurn[] = [
    human("Please add a redis cache to the API layer."),
    assistant("", [{ id: "tu-1", name: "Bash", input: { command: "npm install redis" } }]),
    toolResultRecord(SENTINEL),
    human("No, use a Map instead of redis."),
    assistant("", [
      {
        id: "tu-2",
        name: "AskUserQuestion",
        input: { questions: [{ question: "Which eviction policy should the Map use?" }] },
      },
    ]),
  ];

  it("yields user_message, action-before-correction, user_message, agent_question", () => {
    const sliced = sliceTurns(adaptTurns(session) as TranscriptTurn[]);
    expect(sliced).toEqual([
      { index: 0, kind: "user_message", text: "Please add a redis cache to the API layer." },
      { index: 1, kind: "agent_action_before_correction", text: "Bash: ran npm install redis" },
      { index: 3, kind: "user_message", text: "No, use a Map instead of redis." },
      { index: 4, kind: "agent_question", text: "Which eviction policy should the Map use?" },
    ]);
  });

  it("never carries tool result contents into adapted or sliced output", () => {
    const adapted = adaptTurns(session);
    const sliced = sliceTurns(adapted as TranscriptTurn[]);
    expect(JSON.stringify(adapted)).not.toContain(SENTINEL);
    expect(JSON.stringify(sliced)).not.toContain(SENTINEL);
    expect(JSON.stringify(sliced)).not.toContain(PERM_SENTINEL);
  });
});

describe("adaptTurns: malformed input (N3)", () => {
  it("never throws on null elements, non-string text, missing fields", () => {
    const bad = [
      null,
      undefined,
      5,
      "str",
      { role: "user", isHuman: true, text: 5 },
      { role: "user", isHuman: true, text: null },
      { role: "assistant", text: null, toolUses: null, toolResults: "x" },
      { role: "assistant", text: 7, toolUses: [null, { name: 5 }, { id: "x" }] },
      { role: "user", isHuman: true },
      {},
    ] as unknown as TrackATurn[];
    expect(() => adaptTurns(bad)).not.toThrow();
    expect(() => adaptSessions(bad)).not.toThrow();
    expect(adaptTurns(bad).every((t) => typeof t.text === "string")).toBe(true);
    expect(() => adaptTurns(null as unknown as TrackATurn[])).not.toThrow();
  });
});

describe("adaptTurns: tool input minimization (N4)", () => {
  it("drops Write content and Edit old/new strings", () => {
    const out = adaptTurns([
      assistant("", [{ id: "1", name: "Write", input: { file_path: "src/a.ts", content: "WRITE_SENTINEL" } }]),
      assistant("", [
        { id: "2", name: "Edit", input: { file_path: "src/b.ts", old_string: "OLD_SENTINEL", new_string: "NEW_SENTINEL" } },
      ]),
    ]);
    const json = JSON.stringify(out);
    for (const s of ["WRITE_SENTINEL", "OLD_SENTINEL", "NEW_SENTINEL"]) expect(json).not.toContain(s);
    expect(out[0]!.toolUse!.input).toEqual({ file_path: "src/a.ts" });
    expect(out[1]!.toolUse!.input).toEqual({ file_path: "src/b.ts" });
  });

  it("drops unlisted keys such as pattern, query, env", () => {
    const out = adaptTurns([
      assistant("", [{ id: "1", name: "Grep", input: { pattern: "PAT_SENTINEL", path: "src", extra: "EXTRA_SENTINEL" } }]),
    ]);
    expect(out[0]!.toolUse!.input).toEqual({ path: "src" });
    expect(JSON.stringify(out)).not.toContain("SENTINEL");
  });

  it("keeps only question strings for AskUserQuestion", () => {
    const out = adaptTurns([
      assistant("", [
        {
          id: "1",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Which db?", options: [{ label: "OPT_SENTINEL" }], secret: "S_SENTINEL" }] },
        },
      ]),
    ]);
    expect(out[0]!.toolUse!.input).toEqual({ questions: [{ question: "Which db?" }] });
    expect(JSON.stringify(out)).not.toContain("SENTINEL");
  });
});

describe("adaptTurns: permission reject flag and cwd/repo", () => {
  const withPerm = (decision: "accept" | "reject"): TrackATurn =>
    rec({
      role: "user",
      toolResults: [{ toolUseId: "t", isError: false, content: SENTINEL, permission: { decision, source: PERM_SENTINEL } }],
    });

  it("sets permissionReject only on rejects, never carrying source/content", () => {
    const [rej] = adaptTurns([withPerm("reject")]);
    const [acc] = adaptTurns([withPerm("accept")]);
    expect(rej!.permissionReject).toBe(true);
    expect(acc).not.toHaveProperty("permissionReject");
    expect(JSON.stringify([rej, acc])).not.toMatch(new RegExp(`${SENTINEL}|${PERM_SENTINEL}`));
  });

  it("carries cwd (tildified) and repo on every emitted turn", () => {
    const out = adaptTurns([
      human("hi", { cwd: "/Users/alice/proj", repo: "proj" }),
      assistant("ok", [], { cwd: "/Users/alice/proj", repo: "proj" }),
      withPerm("accept"),
    ]);
    expect(out[0]).toMatchObject({ cwd: "~/proj", repo: "proj" });
    expect(out[1]).toMatchObject({ cwd: "~/proj", repo: "proj" });
    expect(out[2]).toMatchObject({ cwd: "/repo", repo: "repo" });
  });

  it("omits cwd/repo when empty", () => {
    const [t] = adaptTurns([human("hi", { cwd: "", repo: "" })]);
    expect(t).not.toHaveProperty("cwd");
    expect(t).not.toHaveProperty("repo");
  });

  it("preserves per-turn cwd/repo in adaptSessions", () => {
    const m = adaptSessions([
      human("a", { sessionId: "x", cwd: "/w/one", repo: "one" }),
      human("b", { sessionId: "y", cwd: "/w/two", repo: "two" }),
    ]);
    expect(m.get("x")![0]).toMatchObject({ cwd: "/w/one", repo: "one" });
    expect(m.get("y")![0]).toMatchObject({ cwd: "/w/two", repo: "two" });
  });

  it("sliceTurns output is unaffected by cwd/repo", () => {
    const turns = adaptTurns([human("use pnpm", { cwd: "/w/zzcwd", repo: "zzrepo" })]);
    const sliced = sliceTurns(turns);
    expect(sliced).toEqual([{ index: 0, kind: "user_message", text: "use pnpm" }]);
  });
});
