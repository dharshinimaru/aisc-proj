import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyLabels, labelStats, loadLabels, type Labels } from "../src/engine/labels.js";
import { actualOutcome } from "../src/engine/verdict.js";
import type { Decision } from "../src/shared/schema.js";

// All file I/O goes to a temp dir passed explicitly; ~/.personify is never touched.
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "personify-labels-test-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
const pathFor = (name: string): string => join(dir, name);

const VALID: Labels = {
  version: 1,
  rejects: ["r1", "r2"],
  accepts: ["a1"],
  noise: ["n1"],
  proceed: ["p1"],
};

describe("loadLabels", () => {
  it("returns undefined when the file is missing", async () => {
    await expect(loadLabels(pathFor("does-not-exist.json"))).resolves.toBeUndefined();
  });

  it("returns undefined for invalid JSON", async () => {
    const p = pathFor("invalid.json");
    await writeFile(p, "{not json", "utf8");
    await expect(loadLabels(p)).resolves.toBeUndefined();
  });

  it.each([
    ["version 2", { version: 2, rejects: [], accepts: [], noise: [], proceed: [] }],
    ["missing version", { rejects: [], accepts: [], noise: [], proceed: [] }],
    ["missing accepts", { version: 1, rejects: [], noise: [], proceed: [] }],
    ["non-array rejects", { version: 1, rejects: "r1", accepts: [], noise: [], proceed: [] }],
    ["non-string entries", { version: 1, rejects: [1, 2], accepts: [], noise: [], proceed: [] }],
    ["JSON null", null],
    ["JSON array", []],
    ["JSON string", "labels"],
  ])("returns undefined for wrong shape: %s", async (_label, value) => {
    const p = pathFor(`shape-${_label.replace(/\W+/g, "-")}.json`);
    await writeFile(p, JSON.stringify(value), "utf8");
    await expect(loadLabels(p)).resolves.toBeUndefined();
  });

  it("round-trips a valid file and drops unknown fields", async () => {
    const p = pathFor("valid.json");
    await writeFile(p, JSON.stringify({ ...VALID, note: "ignored" }), "utf8");
    await expect(loadLabels(p)).resolves.toEqual(VALID);
  });
});

// ─── applyLabels ──────────────────────────────────────────────────────

type Ctx = { recentActions: string[] };
interface Session {
  sessionId: string;
  decisions: Decision[];
  context?: Record<string, Ctx>;
}

const dec = (id: string, over: Partial<Decision> = {}): Decision => ({
  id,
  userId: "local",
  timestamp: "2026-03-01T10:00:00.000Z",
  source: "history",
  agent: "claude_code",
  type: "library_choice",
  context: { stack: [], phase: "unknown" },
  options: ["Redis", "In-memory"],
  proposed: "Redis",
  chosen: "Redis",
  chosenBy: "user",
  signal: "answer",
  outcome: { status: "kept" },
  ...over,
});

const ctx = (...actions: string[]): Ctx => ({ recentActions: actions });

/** s1: r1 (reject), a1 (accept), n1 (noise), u1 (unlabeled). s2: only noise. s3: proceed. */
const fixtureSessions = (): Session[] => [
  {
    sessionId: "s1",
    decisions: [
      dec("r1", { chosen: "Redis" }),
      dec("a1", { chosen: "In-memory", signal: "answer" }),
      dec("n1"),
      dec("u1", { chosen: "In-memory", signal: "answer" }),
    ],
    context: {
      r1: ctx("Edit: a.ts"),
      a1: ctx("Bash: npm test"),
      n1: ctx("Read: b.ts"),
      u1: ctx("Edit: c.ts"),
    },
  },
  { sessionId: "s2", decisions: [dec("n1")] },
  { sessionId: "s3", decisions: [dec("p1", { signal: "answer", chosen: "Redis" })] },
];

describe("applyLabels", () => {
  it("drops noise-labelled decisions", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    const ids = out.flatMap((s) => s.decisions.map((d) => d.id));
    expect(ids).not.toContain("n1");
  });

  it("drops sessions left with no decisions", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    expect(out.map((s) => s.sessionId)).toEqual(["s1", "s3"]);
    expect(out.every((s) => s.decisions.length > 0)).toBe(true);
  });

  it("turns rejected decisions into a correction with reverted outcome", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    const r1 = out[0]!.decisions.find((d) => d.id === "r1")!;
    expect(r1.signal).toBe("correction");
    expect(r1.outcome).toEqual({ status: "reverted" });
    expect(actualOutcome(r1)).toMatchObject({ kind: "verdict", verdict: "reject" });
  });

  it("changes actualOutcome kind for a rejected multiple-choice decision (choice -> verdict)", () => {
    const original = fixtureSessions()[0]!.decisions[0]!;
    expect(actualOutcome(original).kind).toBe("choice");
    const [relabelled] = applyLabels(fixtureSessions(), VALID)[0]!.decisions;
    expect(relabelled!.id).toBe("r1");
    expect(actualOutcome(relabelled!).kind).toBe("verdict");
  });

  it("turns accepted decisions into accept signals with chosen 'accept'", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    const a1 = out[0]!.decisions.find((d) => d.id === "a1")!;
    expect(a1.signal).toBe("accept");
    expect(a1.chosen).toBe("accept");
    expect(actualOutcome(a1)).toStrictEqual({ kind: "verdict", verdict: "accept" });
  });

  it("treats proceed labels the same as accepts", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    const p1 = out[1]!.decisions[0]!;
    expect(p1.id).toBe("p1");
    expect(p1.signal).toBe("accept");
    expect(p1.chosen).toBe("accept");
  });

  it("leaves unlabelled decisions untouched (same object)", () => {
    const sessions = fixtureSessions();
    const out = applyLabels(sessions, VALID);
    const u1 = out[0]!.decisions.find((d) => d.id === "u1")!;
    expect(u1).toBe(sessions[0]!.decisions[3]);
    expect(u1.signal).toBe("answer");
    expect(u1.chosen).toBe("In-memory");
  });

  it("does not mutate the input sessions", () => {
    const sessions = fixtureSessions();
    const before = structuredClone(sessions);
    const out = applyLabels(sessions, VALID);
    expect(sessions).toEqual(before);
    expect(out).not.toBe(sessions);
    expect(out[0]).not.toBe(sessions[0]);
  });

  it("filters context to surviving decision ids", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    expect(Object.keys(out[0]!.context!).sort()).toEqual(["a1", "r1", "u1"]);
    expect(out[0]!.context!["n1"]).toBeUndefined();
  });

  it("leaves a session without context without a context field", () => {
    const out = applyLabels(fixtureSessions(), VALID);
    expect(out[1]!.context).toBeUndefined();
    expect("context" in out[1]!).toBe(false);
  });
});

describe("labelStats", () => {
  it("counts each label kind and the total", () => {
    expect(labelStats(VALID)).toEqual({ rejects: 2, accepts: 1, noise: 1, proceed: 1, total: 5 });
  });

  it("returns zeros for empty labels", () => {
    const empty: Labels = { version: 1, rejects: [], accepts: [], noise: [], proceed: [] };
    expect(labelStats(empty)).toEqual({ rejects: 0, accepts: 0, noise: 0, proceed: 0, total: 0 });
  });
});
