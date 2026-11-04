import { describe, it, expect } from "vitest";
import {
  formatCeilingReport,
  rocAuc,
  runCeilingTest,
  type CeilingReport,
  type CeilingSession,
} from "../src/engine/ceilingTest.js";
import { averagePrecision } from "../src/engine/detectionBacktest.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";
import { redactSummary, type DecisionFull } from "../src/ingest/decisions.js";
import type { Decision } from "../src/shared/schema.js";

// ─── Fake LLM (routes by model / maxTokens; never a real call) ────────────────
//
// sonnet            -> done check: {p_object, objection, ruleIds}
// haiku, 120 tokens -> goal summary: "GOAL-sNN ..." (NN from the SESS-sNN marker in the first prompt)
// haiku, 2000       -> rule extraction: "[]"
// haiku, 50         -> complaint judge: {verdict}
//
// Variant detection: the unredacted (B) prompts contain the raw email `@example.test` (it sits in
// goalFull, which only B sends); the redacted (A) prompts never do. Item identity: each item's raw
// agent summary starts with `ITEM-<tag>`, which survives redaction in both variants.

const collapse = (s: string, n: number): string => s.replace(/\s+/g, " ").trim().slice(0, n);
const pad = (n: number): string => String(n).padStart(2, "0");
const at = (day: number, minute: number): string => `2026-01-${pad(day)}T10:${pad(minute)}:00.000Z`;

type Kind = "result" | "accept";

interface ItemSpec {
  tag: string;
  kind: Kind;
  ts: string;
  summary?: string;
  tool?: string;
  complaint?: string;
  noFull?: boolean;
}

interface SessionSpec {
  sid: string;
  startedAt: string;
  goalFull?: string;
  items: ItemSpec[];
}

interface Score {
  a: number;
  b: number;
  objA?: string;
  objB?: string;
  failA?: boolean;
  failB?: boolean;
  garbageA?: boolean;
}

interface DoneCall {
  variant: "A" | "B";
  tag: string;
  user: string;
}

interface FakeState {
  done: DoneCall[];
  judge: Array<{ predicted: string; actual: string }>;
  rules: number;
  goal: number;
}

function fakeFor(scores: Record<string, Score> = {}): { llm: LlmClient; state: FakeState } {
  const state: FakeState = { done: [], judge: [], rules: 0, goal: 0 };
  const llm: LlmClient = {
    async complete({ model, user, maxTokens }) {
      if (model === MODELS.sonnet) {
        const variant = user.includes("@example.test") ? "B" : "A";
        const tag = /ITEM-([A-Za-z0-9]+)/.exec(user)?.[1] ?? "?";
        state.done.push({ variant, tag, user });
        const s = scores[tag];
        if (variant === "A" && s?.failA) throw new Error("fake failure A");
        if (variant === "B" && s?.failB) throw new Error("fake failure B");
        if (variant === "A" && s?.garbageA) return "this is not json at all";
        const p = variant === "A" ? (s?.a ?? 0.5) : (s?.b ?? 0.5);
        const obj = variant === "A" ? s?.objA : s?.objB;
        return JSON.stringify({ p_object: p, ...(obj ? { objection: obj } : {}), ruleIds: [] });
      }
      if (model === MODELS.haiku && maxTokens === 120) {
        state.goal++;
        const m = /SESS-(s\d+)/.exec(user);
        return `GOAL-${m?.[1] ?? "sXX"} billing rounding fix`;
      }
      if (model === MODELS.haiku && maxTokens === 2000) {
        state.rules++;
        return "[]";
      }
      if (model === MODELS.haiku && maxTokens === 50) {
        const p = JSON.parse(user) as { predicted: string; actual: string };
        state.judge.push({ predicted: p.predicted, actual: p.actual });
        return JSON.stringify({ verdict: p.predicted.includes("SAME-ME") ? "same" : "different" });
      }
      throw new Error(`unexpected LLM call: ${model} ${maxTokens}`);
    },
  };
  return { llm, state };
}

// ─── Session builder (hand-built CeilingSession; no transcript parsing) ───────

function sessionOf(spec: SessionSpec): CeilingSession {
  const decisions: Decision[] = [];
  const context: CeilingSession["context"] = {};
  const full: Record<string, DecisionFull> = {};
  const goalFull = spec.goalFull ?? `Fix billing rounding (GOALFULL-${spec.sid}), reply to ops@example.test`;
  for (const it of spec.items) {
    const id = `d-${it.tag}`;
    const raw = it.summary ?? `ITEM-${it.tag} The rounding fix is done and the tests pass.`;
    const tool = it.tool ?? `TOOL-${it.tag} ok`;
    const complaint = it.complaint ?? `USERTEXT-${it.tag} the rounding is still wrong`;
    const isResult = it.kind === "result";
    decisions.push({
      id,
      userId: "local",
      timestamp: it.ts,
      source: "history",
      agent: "claude_code",
      chosenBy: "user",
      type: "scope",
      context: { repo: "billing", stack: ["ts"], phase: "production" },
      options: [],
      proposed: `Edit ledger ${it.tag}`,
      ...(isResult
        ? { signal: "correction" as const, chosen: `CHOSEN-${it.tag} switch to the other fix` }
        : { signal: "accept" as const }),
      outcome: { status: "kept" },
    });
    // Redacted side context, derived the same way the extractor derives it.
    context[id] = {
      agentSummary: redactSummary(raw, 400),
      lastToolResults: [{ ok: true, snippet: redactSummary(tool, 160) }],
      userText: redactSummary(complaint, 200),
      recentActions: [],
    };
    if (!it.noFull) {
      full[id] = {
        agentSummaryFull: collapse(raw, 4000),
        toolResultsFull: [{ ok: true, text: collapse(tool, 2000) }],
        goalFull,
      };
    }
  }
  return {
    sessionId: spec.sid,
    startedAt: spec.startedAt,
    decisions,
    firstPrompt: `SESS-${spec.sid} Fix the billing rounding; reply to ops@example.test.`,
    context,
    full,
  };
}

const COLD: SessionSpec = {
  sid: "s01",
  startedAt: at(1, 0),
  items: [
    { tag: "c1", kind: "accept", ts: at(1, 0) },
    { tag: "c2", kind: "result", ts: at(1, 1) },
  ],
};

async function run(
  specs: SessionSpec[],
  scores: Record<string, Score> = {},
  opts: Partial<Parameters<typeof runCeilingTest>[1]> = {},
): Promise<{ report: CeilingReport; state: FakeState }> {
  const { llm, state } = fakeFor(scores);
  const report = await runCeilingTest(
    specs.map(sessionOf),
    { llm, minTrainDecisions: 2, bootstrapIters: 50, concurrency: 1, seed: 1, ...opts },
  );
  return { report, state };
}

const scoredTags = (state: FakeState, variant: "A" | "B" = "A"): string[] =>
  state.done.filter((c) => c.variant === variant).map((c) => c.tag);

const promptsFor = (state: FakeState, tag: string, variant?: "A" | "B"): string[] =>
  state.done.filter((c) => c.tag === tag && (variant === undefined || c.variant === variant)).map((c) => c.user);

// Tiny crafted set: cold S1 (2 accepts), then S2 and S3 each with one result and one accept.
// Scores (A / B): p1 0.9/0.9, n1 0.6/0.3, p2 0.4/0.7, n2 0.2/0.2.
function tinySpecs(opts: { p1?: Partial<ItemSpec>; s02Goal?: string } = {}): SessionSpec[] {
  return [
    COLD,
    {
      sid: "s02",
      startedAt: at(2, 0),
      ...(opts.s02Goal !== undefined ? { goalFull: opts.s02Goal } : {}),
      items: [
        { tag: "p1", kind: "result", ts: at(2, 1), ...(opts.p1 ?? {}) },
        { tag: "n1", kind: "accept", ts: at(2, 2) },
      ],
    },
    {
      sid: "s03",
      startedAt: at(3, 0),
      items: [
        { tag: "p2", kind: "result", ts: at(3, 1) },
        { tag: "n2", kind: "accept", ts: at(3, 2) },
      ],
    },
  ];
}

const TINY_SCORES: Record<string, Score> = {
  p1: { a: 0.9, b: 0.9, objA: "SAME-ME tests still fail", objB: "SAME-ME tests still fail" },
  n1: { a: 0.6, b: 0.3 },
  p2: { a: 0.4, b: 0.7, objA: "a different complaint", objB: "SAME-ME tests still fail" },
  n2: { a: 0.2, b: 0.2 },
};

// ─── rocAuc ───────────────────────────────────────────────────────────────────

describe("rocAuc (Mann-Whitney, hand-computed)", () => {
  it("is 1 when every positive outranks every negative", () => {
    expect(
      rocAuc([
        { score: 0.9, y: 1 },
        { score: 0.8, y: 1 },
        { score: 0.2, y: 0 },
        { score: 0.1, y: 0 },
      ]),
    ).toBe(1);
  });

  it("is 0 when every negative outranks every positive", () => {
    expect(
      rocAuc([
        { score: 0.1, y: 1 },
        { score: 0.9, y: 0 },
      ]),
    ).toBe(0);
  });

  it("counts a tie as 0.5", () => {
    expect(
      rocAuc([
        { score: 0.5, y: 1 },
        { score: 0.5, y: 0 },
      ]),
    ).toBe(0.5);
  });

  it("matches a hand count with mixed ties: pos {0.5, 0.9}, neg {0.5, 0.1} = (0.5+1+1+1)/4", () => {
    const items = [
      { score: 0.5, y: 1 as const },
      { score: 0.9, y: 1 as const },
      { score: 0.5, y: 0 as const },
      { score: 0.1, y: 0 as const },
    ];
    expect(rocAuc(items)).toBeCloseTo(0.875, 12);
  });

  it("matches a hand count without ties: pos {0.9, 0.4}, neg {0.6, 0.2} = 3/4", () => {
    const items = [
      { score: 0.9, y: 1 as const },
      { score: 0.4, y: 1 as const },
      { score: 0.6, y: 0 as const },
      { score: 0.2, y: 0 as const },
    ];
    expect(rocAuc(items)).toBeCloseTo(0.75, 12);
  });

  it("is NaN (not 0 or 1) when there are no items", () => {
    expect(rocAuc([])).toBeNaN();
  });

  it("is NaN when every item is positive", () => {
    expect(
      rocAuc([
        { score: 0.9, y: 1 },
        { score: 0.1, y: 1 },
      ]),
    ).toBeNaN();
  });

  it("is NaN when every item is negative", () => {
    expect(
      rocAuc([
        { score: 0.9, y: 0 },
        { score: 0.1, y: 0 },
      ]),
    ).toBeNaN();
  });
});

describe("averagePrecision reference values used by the ceiling test", () => {
  it("is 0 when there are no positives (defined, not NaN)", () => {
    expect(
      averagePrecision([
        { score: 0.9, y: 0 },
        { score: 0.1, y: 0 },
      ]),
    ).toBe(0);
  });

  it("is 1 when every item is positive", () => {
    expect(
      averagePrecision([
        { score: 0.9, y: 1 },
        { score: 0.1, y: 1 },
      ]),
    ).toBe(1);
  });

  it("matches a hand count: sorted [P, N, P, N] gives (1/2)(1) + (1/2)(2/3) = 5/6", () => {
    const items = [
      { score: 0.9, y: 1 as const },
      { score: 0.8, y: 0 as const },
      { score: 0.7, y: 1 as const },
      { score: 0.6, y: 0 as const },
    ];
    expect(averagePrecision(items)).toBeCloseTo(5 / 6, 12);
  });

  it("matches a hand count with a tie: one P and one N at 0.5 gives 0.5", () => {
    expect(
      averagePrecision([
        { score: 0.5, y: 1 },
        { score: 0.5, y: 0 },
      ]),
    ).toBe(0.5);
  });
});

// ─── Item selection ───────────────────────────────────────────────────────────

describe("runCeilingTest: item selection", () => {
  const SELECTION: SessionSpec[] = [
    COLD,
    {
      sid: "s02",
      startedAt: at(2, 0),
      items: [
        { tag: "r2", kind: "result", ts: at(2, 1) },
        { tag: "a2a", kind: "accept", ts: at(2, 2) },
        { tag: "a2b", kind: "accept", ts: at(2, 3) },
      ],
    },
    {
      sid: "s03",
      startedAt: at(3, 0),
      items: [
        { tag: "r3", kind: "result", ts: at(3, 1) },
        { tag: "a3a", kind: "accept", ts: at(3, 2) },
        { tag: "a3b", kind: "accept", ts: at(3, 3) },
        { tag: "a3c", kind: "accept", ts: at(3, 4) },
      ],
    },
    {
      sid: "s04",
      startedAt: at(4, 0),
      items: [
        { tag: "r4", kind: "result", ts: at(4, 1) },
        { tag: "a4a", kind: "accept", ts: at(4, 2) },
      ],
    },
  ];
  const ACCEPTS = ["a2a", "a2b", "a3a", "a3b", "a3c", "a4a"];
  const RESULTS = ["r2", "r3", "r4"];

  it("includes every result-objection and caps sampled accepts at acceptSample", async () => {
    const { report, state } = await run(SELECTION, {}, { acceptSample: 2, seed: 42 });
    const tags = scoredTags(state);
    expect(report.acceptCandidates).toBe(6);
    expect(report.acceptsSampled).toBe(2);
    expect(report.positives).toBe(3);
    expect(report.items).toBe(5);
    for (const r of RESULTS) expect(tags).toContain(r);
    const sampled = tags.filter((t) => ACCEPTS.includes(t));
    expect(sampled).toHaveLength(2);
  });

  it("never includes cold-start session items", async () => {
    const { state } = await run(SELECTION, {}, { acceptSample: 30, seed: 42 });
    const tags = scoredTags(state);
    expect(tags).not.toContain("c1");
    expect(tags).not.toContain("c2");
  });

  it("sample size is capped by availability when acceptSample is larger", async () => {
    const { report, state } = await run(SELECTION, {}, { acceptSample: 10, seed: 42 });
    expect(report.acceptsSampled).toBe(6);
    expect(report.items).toBe(9);
    expect(scoredTags(state).filter((t) => ACCEPTS.includes(t))).toHaveLength(6);
    expect(report.sessionsSkippedColdStart).toBe(1);
    expect(report.sessionsEvaluated).toBe(3);
  });

  it("is deterministic for a fixed seed", async () => {
    const first = await run(SELECTION, {}, { acceptSample: 2, seed: 42 });
    const second = await run(SELECTION, {}, { acceptSample: 2, seed: 42 });
    const pick = (s: FakeState) => scoredTags(s).filter((t) => ACCEPTS.includes(t)).sort();
    expect(pick(second.state)).toEqual(pick(first.state));
  });

  it("varies the accept sample across seeds (the seed actually drives the shuffle)", async () => {
    const subsets = new Set<string>();
    for (let seed = 1; seed <= 6; seed++) {
      const { state } = await run(SELECTION, {}, { acceptSample: 2, seed });
      subsets.add(scoredTags(state).filter((t) => ACCEPTS.includes(t)).sort().join(","));
    }
    expect(subsets.size).toBeGreaterThanOrEqual(2);
  });
});

// ─── Prompt variants: redacted (A) vs unredacted (B) ─────────────────────────

const RICH_SUMMARY = [
  "ITEM-rich1 Finished the ledger fix and the tests pass.",
  "Key sk-FAKEtestkey0123456789 and ghp_FAKEtestToken0123456789 and AKIAFAKE0000EXAMPLE.",
  "Set password=hunter2hunter in the test env.",
  "-----BEGIN RSA PRIVATE KEY----- MIIFAKEKEYBODY0123456789 -----END RSA PRIVATE KEY-----",
  "Edited /Users/alex/work/billing/src/ledger.ts and wrote to lead17@example.test.",
  `${"f ".repeat(300)}MIDTAIL-rich1`,
  `${"f ".repeat(2500)}TAILEND-rich1`,
].join(" ");

const RICH_TOOL = `TOOLHEAD-rich1 ${"t ".repeat(960)}TOOLEDGE-rich1 ${"t ".repeat(1100)}TOOLPAST-rich1`;

const RICH_GOAL = "Fix billing rounding (GOALFULL-s02), reply to lead17@example.test, workspace /Users/alex/work/billing/src/ledger.ts";

const RICH_SPECS: SessionSpec[] = [
  COLD,
  {
    sid: "s02",
    startedAt: at(2, 0),
    goalFull: RICH_GOAL,
    items: [
      {
        tag: "rich1",
        kind: "result",
        ts: at(2, 1),
        summary: RICH_SUMMARY,
        tool: RICH_TOOL,
        complaint: "USERTEXT-rich1 the ledger still rounds down",
      },
      {
        tag: "later2",
        kind: "accept",
        ts: at(2, 2),
        summary: "ITEM-later2 LATERMARK-later2 done and verified.",
        tool: "LATERTOOL-later2 ok",
      },
    ],
  },
  {
    sid: "s03",
    startedAt: at(3, 0),
    items: [{ tag: "late3", kind: "result", ts: at(3, 1), summary: "ITEM-late3 LATERMARK-late3 done.", tool: "LATERTOOL-late3 ok" }],
  },
];

describe("runCeilingTest: redacted (A) vs unredacted (B) prompts", () => {
  it("scores each item exactly once per variant", async () => {
    const { state } = await run(RICH_SPECS);
    expect(promptsFor(state, "rich1", "A")).toHaveLength(1);
    expect(promptsFor(state, "rich1", "B")).toHaveLength(1);
  });

  it("A (redacted) prompts carry only redacted context", async () => {
    const { state } = await run(RICH_SPECS);
    const [a] = promptsFor(state, "rich1", "A");
    expect(a).toBeDefined();
    // Redacted forms are present.
    expect(a).toContain("[email]");
    expect(a).toContain("ledger.ts");
    expect(a).toContain("GOAL-s02");
    expect(a).toContain("TOOLHEAD-rich1");
    expect(a).toContain("ITEM-rich1");
    // Raw forms and secrets are absent.
    expect(a).not.toContain("lead17@example.test");
    expect(a).not.toContain("/Users/alex");
    expect(a).not.toContain("GOALFULL-s02");
    expect(a).not.toContain("sk-FAKE");
    expect(a).not.toContain("ghp_FAKE");
    expect(a).not.toContain("AKIAFAKE");
    expect(a).not.toContain("hunter2");
    // Summary is capped at 400 in A, tool snippet at 160.
    expect(a).not.toContain("MIDTAIL-rich1");
    expect(a).not.toContain("TOOLEDGE-rich1");
  });

  it("B (unredacted) prompts carry the raw email, path and text the redacted prompt lacks", async () => {
    const { state } = await run(RICH_SPECS);
    const [b] = promptsFor(state, "rich1", "B");
    expect(b).toBeDefined();
    expect(b).toContain("lead17@example.test");
    expect(b).toContain("/Users/alex/work/billing/src/ledger.ts");
    expect(b).toContain("GOALFULL-s02");
    expect(b).toContain("MIDTAIL-rich1"); // beyond A's 400-char summary cap, inside B's 4000
    expect(b).toContain("TOOLHEAD-rich1");
    expect(b).toContain("TOOLEDGE-rich1"); // inside the 2000-char tool result cap
    expect(b).toContain("OK: TOOLHEAD-rich1"); // tool result was ok, so the OK prefix is rendered
  });

  it("B caps the tool result at 2000 chars and the summary at 4000 chars", async () => {
    const { state } = await run(RICH_SPECS);
    const [b] = promptsFor(state, "rich1", "B");
    expect(b).not.toContain("TOOLPAST-rich1"); // beyond 2000 chars of tool text
    expect(b).not.toContain("TAILEND-rich1"); // beyond 4000 chars of summary
  });

  it("B masks obvious secret formats; the raw secrets never reach the model", async () => {
    const { state } = await run(RICH_SPECS);
    const [b] = promptsFor(state, "rich1", "B");
    expect(b).not.toContain("sk-FAKE");
    expect(b).not.toContain("ghp_FAKE");
    expect(b).not.toContain("AKIAFAKE");
    expect(b).not.toContain("hunter2");
    expect(b).not.toContain("MIIFAKEKEYBODY");
    expect(b).toContain("[key]");
    expect(b).toContain("[private-key]");
    expect(b).toContain("password=[redacted]");
  });

  it("no leakage: the current decision's chosen, userText and signal stay out of its own prompts", async () => {
    const { state } = await run(RICH_SPECS);
    for (const p of promptsFor(state, "rich1")) {
      expect(p).not.toContain("CHOSEN-rich1");
      expect(p).not.toContain("USERTEXT-rich1");
      expect(p).not.toContain("correction");
    }
  });

  it("no leakage: later decisions' markers (same session and later session) stay out of earlier prompts", async () => {
    const { state } = await run(RICH_SPECS);
    for (const p of promptsFor(state, "rich1")) {
      expect(p).not.toContain("later2");
      expect(p).not.toContain("late3");
      expect(p).not.toContain("LATERMARK");
      expect(p).not.toContain("LATERTOOL");
    }
    for (const p of promptsFor(state, "later2")) {
      expect(p).not.toContain("late3");
      expect(p).not.toContain("LATERMARK-late3");
    }
  });
});

// ─── Paired drop ──────────────────────────────────────────────────────────────

describe("runCeilingTest: paired drop on scoring failure", () => {
  // S2: f1 (result) fails only in B, f2 (accept). S3: g1 (accept) returns garbage in A, g2 (result),
  // h1 (result) has no full context. Dropped items: f1 and g1. Remaining: f2 (N), g2 (P).
  const FAIL_SPECS: SessionSpec[] = [
    COLD,
    {
      sid: "s02",
      startedAt: at(2, 0),
      items: [
        { tag: "f1", kind: "result", ts: at(2, 1) },
        { tag: "f2", kind: "accept", ts: at(2, 2) },
      ],
    },
    {
      sid: "s03",
      startedAt: at(3, 0),
      items: [
        { tag: "g1", kind: "accept", ts: at(3, 1) },
        { tag: "g2", kind: "result", ts: at(3, 2) },
        { tag: "h1", kind: "result", ts: at(3, 3), noFull: true },
      ],
    },
  ];
  const FAIL_SCORES: Record<string, Score> = {
    f1: { a: 0.7, b: 0.7, failB: true },
    f2: { a: 0.1, b: 0.6 },
    g1: { a: 0.5, b: 0.4, garbageA: true },
    g2: { a: 0.8, b: 0.5, objA: "SAME-ME", objB: "SAME-ME" },
  };

  it("drops an item from both variants when either variant fails, and counts failures per variant", async () => {
    const { report } = await run(FAIL_SPECS, FAIL_SCORES);
    expect(report.redacted.failures).toBe(1);
    expect(report.unredacted.failures).toBe(1);
    expect(report.items).toBe(2);
    expect(report.positives).toBe(1);
    expect(report.negatives).toBe(1);
    expect(report.caveats.join("\n")).toContain("Scoring failures (A 1, B 1)");
  });

  it("removes the dropped items from both variants' statistics identically", async () => {
    const { report } = await run(FAIL_SPECS, FAIL_SCORES);
    // Only f2 (accept, A 0.1 / B 0.6) and g2 (result, A 0.8 / B 0.5) survive.
    expect(report.redacted.meanPObjectPositives).toBeCloseTo(0.8, 12);
    expect(report.unredacted.meanPObjectPositives).toBeCloseTo(0.5, 12);
    expect(report.redacted.meanPObjectNegatives).toBeCloseTo(0.1, 12);
    expect(report.unredacted.meanPObjectNegatives).toBeCloseTo(0.6, 12);
  });

  it("counts a candidate without full context as missing and does not score it", async () => {
    const { report, state } = await run(FAIL_SPECS, FAIL_SCORES);
    expect(report.missingFull).toBe(1);
    expect(promptsFor(state, "h1")).toHaveLength(0);
    expect(report.caveats.join("\n")).toContain("1 candidate decisions lacked full context");
  });

  it("calls the done check once per item per variant, including dropped items", async () => {
    const { report } = await run(FAIL_SPECS, FAIL_SCORES);
    expect(report.llmCalls.scoreRedacted).toBe(4);
    expect(report.llmCalls.scoreUnredacted).toBe(4);
  });
});

// ─── Hand-checked tiny set: AP, ROC-AUC, paired differences ──────────────────

describe("runCeilingTest: hand-checked tiny set", () => {
  it("reports the item counts and base rate", async () => {
    const { report } = await run(tinySpecs(), TINY_SCORES);
    expect(report.sessionsEvaluated).toBe(2);
    expect(report.sessionsWithItems).toBe(2);
    expect(report.sessionsSkippedColdStart).toBe(1);
    expect(report.items).toBe(4);
    expect(report.positives).toBe(2);
    expect(report.negatives).toBe(2);
    expect(report.acceptCandidates).toBe(2);
    expect(report.acceptsSampled).toBe(2);
    expect(report.baseRate).toBeCloseTo(0.5, 12);
    expect(report.missingFull).toBe(0);
  });

  it("A (redacted): PR-AUC 5/6, ROC-AUC 0.75 (hand-computed from p1 .9, n1 .6, p2 .4, n2 .2)", async () => {
    const { report } = await run(tinySpecs(), TINY_SCORES);
    expect(report.redacted.prAuc).toBeCloseTo(5 / 6, 12);
    expect(report.redacted.rocAuc).toBeCloseTo(0.75, 12);
    expect(report.redacted.randomAp).toBeCloseTo(0.5, 12);
    expect(report.redacted.meanPObjectPositives).toBeCloseTo(0.65, 12);
    expect(report.redacted.meanPObjectNegatives).toBeCloseTo(0.4, 12);
  });

  it("B (unredacted): PR-AUC 1, ROC-AUC 1 (hand-computed from p1 .9, n1 .3, p2 .7, n2 .2)", async () => {
    const { report } = await run(tinySpecs(), TINY_SCORES);
    expect(report.unredacted.prAuc).toBeCloseTo(1, 12);
    expect(report.unredacted.rocAuc).toBeCloseTo(1, 12);
    expect(report.unredacted.meanPObjectPositives).toBeCloseTo(0.8, 12);
    expect(report.unredacted.meanPObjectNegatives).toBeCloseTo(0.25, 12);
  });

  it("paired differences are B minus A: PR-AUC +1/6, ROC-AUC +0.25", async () => {
    const { report } = await run(tinySpecs(), TINY_SCORES);
    expect(report.delta.ap).toBeCloseTo(1 / 6, 12);
    expect(report.delta.rocAuc).toBeCloseTo(0.25, 12);
  });

  it("paired differences are negative when B is worse (sign check on a crafted set)", async () => {
    const { report } = await run(
      tinySpecs(),
      { ...TINY_SCORES, p1: { a: 0.9, b: 0.1 }, n1: { a: 0.6, b: 0.8 } },
    );
    expect(report.delta.rocAuc).toBeLessThan(0);
    expect(report.delta.ap).toBeLessThan(0);
  });
});

// ─── Complaint judging ───────────────────────────────────────────────────────

describe("runCeilingTest: complaint judging", () => {
  it("judges each positive under both variants with identical actual complaint text", async () => {
    const { report, state } = await run(tinySpecs(), TINY_SCORES);
    expect(state.judge).toHaveLength(4); // 2 positives x 2 variants
    const count = (s: string) => state.judge.filter((j) => j.actual === s).length;
    expect(count("USERTEXT-p1 the rounding is still wrong")).toBe(2);
    expect(count("USERTEXT-p2 the rounding is still wrong")).toBe(2);
    expect(report.llmCalls.judge).toBe(4);
  });

  it("counts same-intent verdicts separately for each variant", async () => {
    const { report, state } = await run(tinySpecs(), TINY_SCORES);
    // A: p1 "SAME-ME..." (same), p2 "a different complaint" (different) -> 1/2
    // B: p1 "SAME-ME..." (same), p2 "SAME-ME..." (same) -> 2/2
    expect(report.redacted.complaintSame).toBe(1);
    expect(report.redacted.complaintTotal).toBe(2);
    expect(report.unredacted.complaintSame).toBe(2);
    expect(report.unredacted.complaintTotal).toBe(2);
    const predictedForP2 = state.judge.filter((j) => j.actual.includes("USERTEXT-p2")).map((j) => j.predicted);
    expect(predictedForP2.sort()).toEqual(["SAME-ME tests still fail", "a different complaint"].sort());
  });
});

// ─── Bootstrap ───────────────────────────────────────────────────────────────

describe("runCeilingTest: bootstrap", () => {
  it("is deterministic for a fixed seed (whole report equal across runs)", async () => {
    const first = await run(tinySpecs(), TINY_SCORES, { bootstrapIters: 200, seed: 5 });
    const second = await run(tinySpecs(), TINY_SCORES, { bootstrapIters: 200, seed: 5 });
    expect(second.report).toEqual(first.report);
  });

  it("returns ordered 95% intervals for both paired differences", async () => {
    const { report } = await run(tinySpecs(), TINY_SCORES, { bootstrapIters: 200, seed: 5 });
    expect(report.delta.apCi).not.toBeNull();
    expect(report.delta.rocAucCi).not.toBeNull();
    const [apLo, apHi] = report.delta.apCi!;
    const [rLo, rHi] = report.delta.rocAucCi!;
    expect(apLo).toBeLessThanOrEqual(apHi);
    expect(rLo).toBeLessThanOrEqual(rHi);
  });
});

// ─── Degenerate classes: defined and NaN-safe ─────────────────────────────────

describe("runCeilingTest: degenerate class balance", () => {
  it("all accepts (no positives): AP 0, ROC-AUC NaN, both intervals null, no throw", async () => {
    const { report } = await run([
      COLD,
      { sid: "s02", startedAt: at(2, 0), items: [{ tag: "a1", kind: "accept", ts: at(2, 1) }, { tag: "a2", kind: "accept", ts: at(2, 2) }] },
      { sid: "s03", startedAt: at(3, 0), items: [{ tag: "a3", kind: "accept", ts: at(3, 1) }] },
    ]);
    expect(report.positives).toBe(0);
    expect(report.negatives).toBe(3);
    expect(report.baseRate).toBe(0);
    expect(report.redacted.prAuc).toBe(0);
    expect(report.unredacted.prAuc).toBe(0);
    expect(report.redacted.rocAuc).toBeNaN();
    expect(report.unredacted.rocAuc).toBeNaN();
    expect(report.redacted.complaintTotal).toBe(0);
    expect(report.delta.apCi).toBeNull();
    expect(report.delta.rocAucCi).toBeNull();
  });

  it("all results (no negatives): AP 1, ROC-AUC NaN", async () => {
    const { report } = await run([
      COLD,
      { sid: "s02", startedAt: at(2, 0), items: [{ tag: "r1", kind: "result", ts: at(2, 1) }, { tag: "r2", kind: "result", ts: at(2, 2) }] },
    ]);
    expect(report.positives).toBe(2);
    expect(report.negatives).toBe(0);
    expect(report.redacted.prAuc).toBe(1);
    expect(report.redacted.rocAuc).toBeNaN();
    expect(report.redacted.randomAp).toBe(1);
    expect(report.delta.rocAucCi).toBeNull();
  });

  it("no items at all: no throw, NaN for ratios, no NaN leaking into the formatted report", async () => {
    const { report } = await run([COLD]);
    expect(report.items).toBe(0);
    expect(report.baseRate).toBeNaN();
    expect(report.redacted.rocAuc).toBeNaN();
    expect(formatCeilingReport(report)).not.toContain("NaN");
  });
});

// ─── formatCeilingReport ─────────────────────────────────────────────────────

describe("formatCeilingReport", () => {
  const MARK_SPECS = (): SessionSpec[] =>
    tinySpecs({
      p1: {
        summary: "ITEM-p1 FMTMARK-summary sk-FAKEFORMAT123456 is done.",
        tool: "FMTMARK-tool result",
        complaint: "FMTMARK-complaint text",
      },
      s02Goal: "FMTMARK-goal ops@example.test in /Users/alex/work/app/src/index.ts",
    });

  it("prints the hand-checked numbers", async () => {
    const { report } = await run(tinySpecs(), TINY_SCORES);
    const out = formatCeilingReport(report);
    expect(out).toContain("Items: 4 (2 result-objections, 2 sampled accepts of 2 candidates)");
    expect(out).toContain("PR-AUC 0.83 (random 0.50), ROC-AUC 0.75");
    expect(out).toContain("PR-AUC 1.00 (random 0.50), ROC-AUC 1.00");
    expect(out).toContain("complaint same 1/2");
    expect(out).toContain("complaint same 2/2");
    expect(out).toContain("PR-AUC:  +0.17");
    expect(out).toContain("ROC-AUC: +0.25");
  });

  it("prints numbers only: no goals, summaries, tool results, complaints, objections, secrets, emails or paths", async () => {
    const { report } = await run(MARK_SPECS(), TINY_SCORES);
    const out = formatCeilingReport(report);
    for (const forbidden of [
      "FMTMARK",
      "sk-FAKE",
      "@example.test",
      "/Users/",
      "index.ts",
      "ITEM-",
      "TOOL-",
      "USERTEXT",
      "SAME-ME",
      "a different complaint",
      "GOAL-s",
      "SESS-",
    ]) {
      expect(out).not.toContain(forbidden);
    }
  });

  it("renders NaN as n/a for empty classes", async () => {
    const { report } = await run([
      COLD,
      { sid: "s02", startedAt: at(2, 0), items: [{ tag: "a1", kind: "accept", ts: at(2, 1) }] },
    ]);
    const out = formatCeilingReport(report);
    expect(out).toContain("ROC-AUC n/a");
    expect(out).toContain("mean pObject pos n/a");
    expect(out).not.toContain("NaN");
  });

  it("works on a hand-built report with every numeric field set", () => {
    const v = { prAuc: 0.5, rocAuc: 0.6, randomAp: 0.25, meanPObjectPositives: 0.7, meanPObjectNegatives: 0.2, complaintSame: 3, complaintTotal: 4, failures: 1 };
    const r: CeilingReport = {
      sessionsEvaluated: 5,
      sessionsWithItems: 4,
      sessionsSkippedColdStart: 1,
      items: 8,
      positives: 2,
      negatives: 6,
      acceptCandidates: 40,
      acceptsSampled: 6,
      missingFull: 0,
      baseRate: 0.25,
      redacted: v,
      unredacted: { ...v, prAuc: 0.55, rocAuc: 0.65, complaintSame: 4 },
      delta: { ap: 0.05, rocAuc: 0.05, apCi: [-0.1, 0.2], rocAucCi: null },
      llmCalls: { rules: 1, goal: 4, scoreRedacted: 8, scoreUnredacted: 8, judge: 8, total: 29 },
      caveats: ["one caveat"],
    };
    const out = formatCeilingReport(r);
    expect(out).toContain("LLM calls: 29 (rules 1, goal 4, score-A 8, score-B 8, judge 8)");
    expect(out).toContain("PR-AUC:  +0.05 [-0.10, 0.20]");
    expect(out).toContain("ROC-AUC: +0.05 n/a");
    expect(out).toContain("  - one caveat");
  });
});
