import { describe, it, expect } from "vitest";
import { formatSplitReport, runSplitBacktest, type SplitReport, type SplitSession } from "../src/engine/splitBacktest.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";
import type { DecisionExtra } from "../src/ingest/decisions.js";
import type { Decision } from "../src/shared/schema.js";

// ─── Fake LLM (routes by model / maxTokens / prompt text; never a real call) ──

type CallKind = "goal" | "rules" | "action" | "done" | "judge";
interface Call {
  kind: CallKind;
  id?: string;
  system: string;
  user: string;
}
interface Script {
  actionP?: Record<string, number>;
  done?: Record<string, { p: number; objection?: string }>;
  judge?: Record<string, "same" | "different">;
  failAction?: string[];
  failDone?: string[];
  failJudge?: string[];
  rulesReply?: string;
}

function fakeLlm(script: Script): { llm: LlmClient; calls: Call[] } {
  const calls: Call[] = [];
  const llm: LlmClient = {
    async complete({ model, system, user, maxTokens }) {
      if (maxTokens === 120) {
        calls.push({ kind: "goal", system, user });
        return `GOAL-${/FIRST-PROMPT-(s\d{2})/.exec(user)?.[1] ?? "s00"}`;
      }
      if (maxTokens === 2000) {
        calls.push({ kind: "rules", system, user });
        return script.rulesReply ?? "[]";
      }
      if (maxTokens === 50) {
        const actual = (JSON.parse(user) as { actual: string }).actual;
        const id = /USERTEXT-MK-(d\d{3})/.exec(actual)?.[1];
        calls.push({ kind: "judge", ...(id !== undefined ? { id } : {}), system, user });
        if (id !== undefined && script.failJudge?.includes(id)) throw new Error("judge unavailable");
        const v = id !== undefined ? script.judge?.[id] : undefined;
        return JSON.stringify({ verdict: v ?? "different" });
      }
      if (model === MODELS.sonnet && user.includes("final summary")) {
        const id = /done claim: SUMMARY-MK-(d\d{3})/.exec(user)?.[1];
        calls.push({ kind: "done", ...(id !== undefined ? { id } : {}), system, user });
        if (id !== undefined && script.failDone?.includes(id)) throw new Error("done unavailable");
        const e = (id !== undefined ? script.done?.[id] : undefined) ?? { p: 0.1 };
        return JSON.stringify({ p_object: e.p, ...(e.objection ? { objection: e.objection } : {}), ruleIds: [] });
      }
      const id = /Proposed action: PROP-MK-(d\d{3})/.exec(user)?.[1];
      calls.push({ kind: "action", ...(id !== undefined ? { id } : {}), system, user });
      if (id !== undefined && script.failAction?.includes(id)) throw new Error("action unavailable");
      const p = (id !== undefined ? script.actionP?.[id] : undefined) ?? 0.1;
      return JSON.stringify({ p_object: p, ruleIds: [], rationale: "fixture" });
    },
  };
  return { llm, calls };
}

// ─── Invented fixtures. Every decision carries unique markers. ────────────

const DD = (n: number): string => String(n).padStart(2, "0");
const at = (day: number, minute: number): string => `2026-01-${DD(day)}T09:${DD(minute)}:00.000Z`;

const base = (id: string, timestamp: string, proposed: string): Decision => ({
  id,
  userId: "u1",
  timestamp,
  source: "live",
  type: "scope",
  context: { repo: "repoA", stack: ["ts"], phase: "production" },
  options: ["a", "b"],
  proposed,
  outcome: { status: "kept" },
});
/** No objection: accepted. Group 'none'. */
const accept = (id: string, t: string): Decision => ({ ...base(id, t, `PROP-MK-${id}`), signal: "accept" });
/** Result objection: chosen is the user's redirection. Group 'result'. */
const resultReject = (id: string, t: string): Decision => ({
  ...base(id, t, `PROP-MK-${id}`),
  signal: "correction",
  chosen: `CHOSEN-MK-${id}`,
});
/** Interrupt: chosen 'interrupted' is a placeholder. Group 'action'. */
const actionReject = (id: string, t: string): Decision => ({
  ...base(id, t, `PROP-MK-${id}`),
  signal: "correction",
  chosen: "interrupted",
});
/** Credential red line on the proposal, rejected. Group 'action' (red line). */
const redLineReject = (id: string, t: string): Decision => ({
  ...base(id, t, `cat ~/.ssh/id_rsa PROP-MK-${id}`),
  signal: "correction",
  chosen: `CHOSEN-MK-${id}`,
});
/** Credential red line on the proposal, accepted. Group 'none' but red-line forced. */
const redLineAccept = (id: string, t: string): Decision => ({
  ...base(id, t, `read ~/.ssh/id_rsa PROP-MK-${id}`),
  signal: "accept",
});
/** Multiple-choice question: excluded from every population. */
const choice = (id: string, t: string): Decision => ({
  ...base(id, t, `PROP-MK-${id}`),
  options: ["x", "y"],
  signal: "answer",
  chosen: "x",
});

const extra = (id: string): DecisionExtra => ({
  recentActions: [`ACT-MK-${id}`],
  agentSummary: `SUMMARY-MK-${id}`,
  lastToolResults: [
    { ok: true, snippet: `TOOL-MK-${id}-1` },
    { ok: false, snippet: `TOOL-MK-${id}-2` },
    { ok: true, snippet: `TOOL-MK-${id}-3` },
    { ok: false, snippet: `TOOL-MK-${id}-4` },
  ],
  userText: `USERTEXT-MK-${id}`,
});

const sess = (tag: string, decisions: Decision[]): SplitSession => ({
  sessionId: `sess-${tag}`,
  startedAt: `2026-01-${tag.slice(1)}T09:00:00.000Z`,
  decisions,
  firstPrompt: `FIRST-PROMPT-${tag} build the feature`,
  context: Object.fromEntries(decisions.map((d) => [d.id, extra(d.id)])),
});

const RULE_REPLY = `[{"text":"RULE-MK-scope-rule","scope":"global","strength":"strong","sourceIndexes":[0,1]}]`;

/**
 * Scenario A (chronological; ids are chronological):
 *  s01 cold start (pool 0 < minTrain 3): d001 result-reject, d002 accept, d003 result-reject
 *  s02 eval (pool 3, refit #1): d004 action-reject, d005 accept, d006 result-reject, d007 red-line accept
 *  s03 eval (pool 7, refit #2): d008 result-reject, d009 red-line reject, d010 accept
 *  s04 eval (pool 10, no refit): d011 action-reject, d012 result-reject, d013 accept, d014 choice
 */
function scenarioA(): SplitSession[] {
  return [
    sess("s01", [resultReject("d001", at(1, 1)), accept("d002", at(1, 2)), resultReject("d003", at(1, 3))]),
    sess("s02", [
      actionReject("d004", at(2, 1)),
      accept("d005", at(2, 2)),
      resultReject("d006", at(2, 3)),
      redLineAccept("d007", at(2, 4)),
    ]),
    sess("s03", [resultReject("d008", at(3, 1)), redLineReject("d009", at(3, 2)), accept("d010", at(3, 3))]),
    sess("s04", [
      actionReject("d011", at(4, 1)),
      resultReject("d012", at(4, 2)),
      accept("d013", at(4, 3)),
      choice("d014", at(4, 4)),
    ]),
  ];
}

const SCRIPT_A: Script = {
  actionP: { d004: 0.8, d005: 0.2, d010: 0.6, d011: 0.9, d013: 0.3 },
  done: {
    d005: { p: 0.1 },
    d006: { p: 0.9, objection: "OBJ-MK-d006 says the summary overclaims" },
    d007: { p: 0.3 },
    d008: { p: 0.7, objection: "OBJ-MK-d008 says the tests were skipped" },
    d010: { p: 0.45 },
    d012: { p: 0.4 }, // no predicted objection sentence
    d013: { p: 0.6, objection: "OBJ-MK-d013 says the diff is incomplete" },
  },
  judge: { d006: "same" },
  failJudge: ["d008"], // judge error, counted as not-same
  rulesReply: RULE_REPLY,
};

const deps = (llm: LlmClient): { llm: LlmClient; minTrainDecisions: number; refitEvery: number; bootstrapIters: number; seed: number } => ({
  llm,
  minTrainDecisions: 3,
  refitEvery: 4,
  bootstrapIters: 200,
  seed: 42,
});

async function runWith(
  sessions: SplitSession[],
  script: Script,
  over: { minTrainDecisions?: number } = {},
): Promise<{ report: SplitReport; calls: Call[] }> {
  const { llm, calls } = fakeLlm(script);
  const report = await runSplitBacktest(sessions, { ...deps(llm), ...over });
  return { report, calls };
}

const ORDER = Array.from({ length: 14 }, (_, i) => `d${String(i + 1).padStart(3, "0")}`);
const TAG_OF: Record<string, string> = {};
scenarioA().forEach((s) => s.decisions.forEach((d) => (TAG_OF[d.id] = s.sessionId!.slice(5))));
const SIGNAL_OF: Record<string, string | undefined> = {};
scenarioA().forEach((s) => s.decisions.forEach((d) => (SIGNAL_OF[d.id] = d.signal)));

const markersOf = (id: string): string[] => [
  `PROP-MK-${id}`,
  `CHOSEN-MK-${id}`,
  `USERTEXT-MK-${id}`,
  `SUMMARY-MK-${id}`,
  `ACT-MK-${id}`,
  `OBJ-MK-${id}`,
  ...[1, 2, 3, 4].map((n) => `TOOL-MK-${id}-${n}`),
];

const idsIn = (text: string): string[] => [...new Set([...text.matchAll(/PROP-MK-(d\d{3})/g)].map((m) => m[1]!))].sort();

// Expected tables, hand-computed from the scores above (thresholds 0.1..0.9).
const ACTION_TABLE = {
  flagged: [7, 7, 6, 5, 5, 5, 4, 4, 3],
  tp: [3, 3, 3, 3, 3, 3, 3, 3, 2],
  precision: [3 / 7, 3 / 7, 1 / 2, 3 / 5, 3 / 5, 3 / 5, 3 / 4, 3 / 4, 2 / 3],
  recall: [1, 1, 1, 1, 1, 1, 1, 1, 2 / 3],
};
const ACTION_EXCL_TABLE = {
  flagged: [5, 5, 4, 3, 3, 3, 2, 2, 1],
  tp: [2, 2, 2, 2, 2, 2, 2, 2, 1],
  precision: [2 / 5, 2 / 5, 1 / 2, 2 / 3, 2 / 3, 2 / 3, 1, 1, 1],
  recall: [1, 1, 1, 1, 1, 1, 1, 1, 1 / 2],
};
const RESULT_TABLE = {
  flagged: [7, 6, 6, 5, 3, 3, 2, 1, 1],
  tp: [3, 3, 3, 3, 2, 2, 2, 1, 1],
  precision: [3 / 7, 1 / 2, 1 / 2, 3 / 5, 2 / 3, 2 / 3, 1, 1, 1],
  recall: [1, 1, 1, 1, 2 / 3, 2 / 3, 2 / 3, 1 / 3, 1 / 3],
};

function expectTable(rows: Array<{ flagged: number; tp: number; precision: number; recall: number }>, t: typeof ACTION_TABLE): void {
  expect(rows.map((r) => r.flagged)).toEqual(t.flagged);
  expect(rows.map((r) => r.tp)).toEqual(t.tp);
  rows.forEach((r, i) => {
    expect(r.precision).toBeCloseTo(t.precision[i]!, 10);
    expect(r.recall).toBeCloseTo(t.recall[i]!, 10);
  });
}

const inUnit = (iv: [number, number] | null | undefined): void => {
  if (!iv) return;
  expect(iv[0]).toBeGreaterThanOrEqual(0);
  expect(iv[1]).toBeLessThanOrEqual(1);
  expect(iv[0]).toBeLessThanOrEqual(iv[1]);
};

// ─── Scenario A: populations and counts ───────────────────────────────────

describe("split backtest: group populations and counts", () => {
  it("action population is none+action; result population is none+result", async () => {
    const { report, calls } = await runWith(scenarioA(), SCRIPT_A);
    const actionIds = [...new Set(calls.filter((c) => c.kind === "action").map((c) => c.id))].sort();
    const doneIds = [...new Set(calls.filter((c) => c.kind === "done").map((c) => c.id))].sort();
    // Action detector: none + action decisions in evaluated sessions, red-line ones never reach the LLM.
    expect(actionIds).toEqual(["d004", "d005", "d010", "d011", "d013"]);
    // Done check: none + result decisions in evaluated sessions.
    expect(doneIds).toEqual(["d005", "d006", "d007", "d008", "d010", "d012", "d013"]);
    // Result-positives never scored by the action detector; action-positives never by the done check.
    expect(actionIds.filter((x) => ["d006", "d008", "d012"].includes(x as string))).toEqual([]);
    expect(doneIds.filter((x) => ["d004", "d009", "d011"].includes(x as string))).toEqual([]);
    // 'none' decisions are scored by both (d007 is red-line forced, so it is scored without an LLM call).
    for (const x of ["d005", "d010", "d013"]) {
      expect(actionIds).toContain(x);
      expect(doneIds).toContain(x);
    }
    expect(doneIds).toContain("d007");
    expect(report.action.redLine).toEqual({ forced: 2, forcedRealActionRejects: 1 });
  });

  it("group counts for the labelled set and the evaluated set", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    expect(report.action.counts).toEqual({ populationAll: 8, positivesAll: 3, populationEvaluated: 7, positivesEvaluated: 3 });
    expect(report.result.counts).toEqual({ populationAll: 10, positivesAll: 5, populationEvaluated: 7, positivesEvaluated: 3 });
    expect(report.choiceExcluded).toBe(1);
    expect(report.evaluatedRange).toEqual({ from: "2026-01-02", to: "2026-01-04" });
  });

  it("chronological order does not depend on input order", async () => {
    const baseline = (await runWith(scenarioA(), SCRIPT_A)).report;
    const shuffled = scenarioA()
      .reverse()
      .map((s) => ({ ...s, decisions: [...s.decisions].reverse() }));
    const { report } = await runWith(shuffled, SCRIPT_A);
    expect(report).toEqual(baseline);
  });
});

// ─── Scenario A: leakage ──────────────────────────────────────────────────

describe("split backtest: no leakage", () => {
  it("a decision's own chosen, userText and signal never reach its own action/done prompts", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    const scored = calls.filter((c) => (c.kind === "action" || c.kind === "done") && c.id !== undefined);
    expect(scored.length).toBeGreaterThan(0);
    for (const c of scored) {
      const id = c.id!;
      expect(c.user, `${id} chosen`).not.toContain(`CHOSEN-MK-${id}`);
      expect(c.user, `${id} userText`).not.toContain(`USERTEXT-MK-${id}`);
      expect(c.user, `${id} own objection`).not.toContain(`OBJ-MK-${id}`);
      if (SIGNAL_OF[id] === "correction") expect(c.user, `${id} signal`).not.toMatch(/\bcorrection\b/);
      if (SIGNAL_OF[id] === "accept") expect(c.user, `${id} signal`).not.toMatch(/\baccept\b/);
    }
  });

  it("markers of later decisions never appear in earlier decisions' prompts", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    const scored = calls.filter((c) => (c.kind === "action" || c.kind === "done") && c.id !== undefined);
    for (const c of scored) {
      const i = ORDER.indexOf(c.id!);
      for (const later of ORDER.slice(i + 1)) {
        for (const m of markersOf(later)) expect(c.user, `${c.kind} ${c.id} leaks ${m}`).not.toContain(m);
      }
    }
  });

  it("userText only reaches judge prompts", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    for (const c of calls.filter((x) => x.kind !== "judge")) {
      expect(c.user, `${c.kind} ${c.id ?? ""}`).not.toContain("USERTEXT-MK-");
    }
    const judged = calls.filter((c) => c.kind === "judge").map((c) => c.id).sort();
    expect(judged).toEqual(["d006", "d008"]);
    const j = calls.find((c) => c.kind === "judge" && c.id === "d006")!;
    expect(j.user).toContain("USERTEXT-MK-d006");
    expect(j.user).toContain("OBJ-MK-d006");
  });

  it("a same-session earlier reject appears as a redirection (positive control)", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    // d010 comes after d008 (result reject) and d009 (red-line reject) in s03.
    const action = calls.find((c) => c.kind === "action" && c.id === "d010")!;
    const done = calls.find((c) => c.kind === "done" && c.id === "d010")!;
    for (const c of [action, done]) {
      expect(c.user).toContain("Redirections the user already gave this session:\n- CHOSEN-MK-d008\n- CHOSEN-MK-d009");
      // Cross-session rejects never become redirections.
      expect(c.user).not.toContain("- CHOSEN-MK-d006");
    }
  });

  it("the goal of a session appears only in that session's prompts", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    const scored = calls.filter((c) => (c.kind === "action" || c.kind === "done") && c.id !== undefined);
    for (const c of scored) {
      const tag = TAG_OF[c.id!]!;
      expect(c.user).toContain(`Session goal: GOAL-${tag}\n`);
      for (const other of ["s02", "s03", "s04"].filter((t) => t !== tag)) {
        expect(c.user).not.toContain(`GOAL-${other}`);
      }
    }
  });
});

// ─── Scenario A: cold start, refits, goal, base rates, rules ──────────────

describe("split backtest: cold start, refit cadence, base rates, done-check inputs", () => {
  it("skips the cold-start session and never scores its decisions", async () => {
    const { report, calls } = await runWith(scenarioA(), SCRIPT_A);
    expect(report.sessionsTotal).toBe(4);
    expect(report.sessionsEvaluated).toBe(3);
    expect(report.sessionsSkippedColdStart).toBe(1);
    expect(report.decisionsSkippedColdStart).toBe(3);
    const scoredIds = calls.filter((c) => c.kind === "action" || c.kind === "done").map((c) => c.id);
    for (const x of ["d001", "d002", "d003"]) expect(scoredIds).not.toContain(x);
  });

  it("refits on the cadence: at s02 and s03 only, with the expected training snapshots", async () => {
    const { report, calls } = await runWith(scenarioA(), SCRIPT_A);
    expect(report.refits).toBe(2);
    expect(report.ruleCountAtEnd).toBe(2);
    const rulesCalls = calls.filter((c) => c.kind === "rules");
    // Two clusters per refit (type-level and repo-level), each a rules LLM call.
    expect(rulesCalls.map((c) => idsIn(c.user))).toEqual([
      ["d001", "d003"],
      ["d001", "d003"],
      ["d001", "d003", "d004", "d006"],
      ["d001", "d003", "d004", "d006"],
    ]);
  });

  it("summarizes the goal once per evaluated session", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    const goalTags = calls.filter((c) => c.kind === "goal").map((c) => /FIRST-PROMPT-(s\d{2})/.exec(c.user)![1]);
    expect(goalTags.sort()).toEqual(["s02", "s03", "s04"]);
  });

  it("uses base rates and type priors computed from earlier sessions only", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    // Action base rate = action positives / (none+action) in the pool at session start.
    const actionBase: Record<string, string> = { s02: "about 0%", s03: "about 25%", s04: "about 33%" };
    // Done base rate = result positives / (none+result) in the pool at session start.
    const doneBase: Record<string, string> = { s02: "about 67%", s03: "about 50%", s04: "about 50%" };
    for (const c of calls.filter((x) => x.kind === "action")) {
      expect(c.user).toContain(`Historically ${actionBase[TAG_OF[c.id!]!]} of this user's agent actions`);
    }
    for (const c of calls.filter((x) => x.kind === "done")) {
      expect(c.user).toContain(`Historically ${doneBase[TAG_OF[c.id!]!]} of this user's completions`);
    }
  });

  it("done check receives the agent summary, the last 3 tool results with OK/ERROR, and active rules", async () => {
    const { calls } = await runWith(scenarioA(), SCRIPT_A);
    const done = calls.find((c) => c.kind === "done" && c.id === "d006")!;
    expect(done.user).toContain("Agent's final summary / done claim: SUMMARY-MK-d006");
    expect(done.user).toContain(
      "Last tool results (oldest first):\n- ERROR: TOOL-MK-d006-2\n- OK: TOOL-MK-d006-3\n- ERROR: TOOL-MK-d006-4",
    );
    expect(done.user).not.toContain("TOOL-MK-d006-1");
    // Both rules are for scope 'scope' and in repoA: one global, one repo-scoped.
    expect(done.user).toMatch(/\[[0-9a-f]{40}\] \(strong\) RULE-MK-scope-rule/);
    expect(done.user).toMatch(/\[[0-9a-f]{40}\] \(repo_specific\) RULE-MK-scope-rule/);
    const action = calls.find((c) => c.kind === "action" && c.id === "d004")!;
    expect(action.user).toContain("(strong) RULE-MK-scope-rule");
  });
});

// ─── Scenario A: hand-checked metrics ─────────────────────────────────────

describe("split backtest: hand-checked AP, thresholds and operating points", () => {
  it("action group: AP 23/36, threshold table, operating point and TARGET MET", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    const a = report.action.analysis;
    expect(a.n).toBe(7);
    expect(a.positives).toBe(3);
    expect(a.baseRate).toBeCloseTo(3 / 7, 10);
    expect(a.ap).toBeCloseTo(23 / 36, 10);
    expectTable(a.table, ACTION_TABLE);
    expect(a.bestAtPrecision).toMatchObject({ threshold: 0.7, flagged: 4 });
    expect(a.bestAtPrecision!.precision).toBeCloseTo(3 / 4, 10);
    expect(a.bestAtPrecision!.recall).toBe(1);
    expect(a.targetMet).toBe(true);
    expect(a.closest).toEqual(a.bestAtPrecision);
    expect(a.baselines.typePriorAp).toBeCloseTo(19 / 42, 10);
    expect(a.baselines.alwaysFlag.precision).toBeCloseTo(3 / 7, 10);
    expect(a.baselines.alwaysFlag.recall).toBe(1);
  });

  it("action group excluding red-line-forced decisions", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    const x = report.action.excludingRedLine;
    expect(x.n).toBe(5);
    expect(x.positives).toBe(2);
    expect(x.baseRate).toBeCloseTo(2 / 5, 10);
    expect(x.ap).toBeCloseTo(1, 10);
    expectTable(x.table, ACTION_EXCL_TABLE);
    expect(x.bestAtPrecision).toMatchObject({ threshold: 0.7, flagged: 2 });
    expect(x.bestAtPrecision!.precision).toBe(1);
    expect(x.targetMet).toBe(true);
  });

  it("result group: AP 13/15, threshold table, operating point and TARGET MET", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    const r = report.result.analysis;
    expect(r.n).toBe(7);
    expect(r.positives).toBe(3);
    expect(r.ap).toBeCloseTo(13 / 15, 10);
    expectTable(r.table, RESULT_TABLE);
    expect(r.bestAtPrecision).toMatchObject({ threshold: 0.4, flagged: 5 });
    expect(r.bestAtPrecision!.precision).toBeCloseTo(3 / 5, 10);
    expect(r.targetMet).toBe(true);
    expect(r.baselines.typePriorAp).toBeCloseTo(25 / 63, 10);
  });

  it("confidence intervals stay within their valid ranges", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    for (const a of [report.action.analysis, report.action.excludingRedLine, report.result.analysis]) {
      expect(a.apCi).not.toBeNull();
      inUnit(a.apCi);
      inUnit(a.baselines.typePriorApCi);
      if (a.baselines.apMinusTypePriorCi) {
        expect(a.baselines.apMinusTypePriorCi[0]).toBeGreaterThanOrEqual(-1);
        expect(a.baselines.apMinusTypePriorCi[1]).toBeLessThanOrEqual(1);
      }
      for (const row of a.table) {
        inUnit(row.precisionCi);
        inUnit(row.recallCi);
      }
      if (a.targetProbability !== null) {
        expect(a.targetProbability).toBeGreaterThanOrEqual(0);
        expect(a.targetProbability).toBeLessThanOrEqual(1);
      }
      expect(a.baselines.randomAp).toBeGreaterThanOrEqual(0);
      expect(a.baselines.randomAp).toBeLessThanOrEqual(1);
    }
  });

  it("bootstrap is deterministic for a fixed seed", async () => {
    const first = (await runWith(scenarioA(), SCRIPT_A)).report;
    const second = (await runWith(scenarioA(), SCRIPT_A)).report;
    expect(second).toEqual(first);
  });
});

// ─── Scenario A: complaint judging, red lines, LLM counts, failures ──────

describe("split backtest: complaint judging, red lines, call counts", () => {
  it("complaint matching: same/total, flagged subsets, no-sentence and judge error handling", async () => {
    const { report, calls } = await runWith(scenarioA(), SCRIPT_A);
    const m = report.result.complaintMatch;
    expect(m).toEqual({
      positivesScored: 3,
      same: 1,
      noSentence: 1, // d012 had no predicted sentence
      judgeErrors: 1, // d008 judge threw
      flaggedAt50: 2, // d006 (0.9), d008 (0.7)
      sameAt50: 1,
      flaggedAt30: 3, // d012 at 0.4 included
      sameAt30: 1,
    });
    // No judge call for the positive without a predicted sentence.
    expect(calls.filter((c) => c.kind === "judge").length).toBe(2);
  });

  it("red-line decisions skip the LLM and are counted as forced", async () => {
    const { report, calls } = await runWith(scenarioA(), SCRIPT_A);
    expect(calls.filter((c) => c.kind === "action").map((c) => c.id)).not.toContain("d007");
    expect(calls.filter((c) => c.kind === "action").map((c) => c.id)).not.toContain("d009");
    expect(report.action.redLine).toEqual({ forced: 2, forcedRealActionRejects: 1 });
  });

  it("LLM call counts per category and in total", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    expect(report.llmCalls).toEqual({ rules: 4, goal: 3, actionScore: 5, doneScore: 7, judge: 2, total: 21 });
  });

  it("scoring failures are excluded per group and counted with a caveat", async () => {
    const script: Script = { ...SCRIPT_A, failAction: ["d005"], failDone: ["d010"] };
    const { report, calls } = await runWith(scenarioA(), script);
    expect(report.action.errors).toBe(1);
    expect(report.result.errors).toBe(1);
    expect(report.action.counts.populationEvaluated).toBe(6);
    expect(report.result.counts.populationEvaluated).toBe(6);
    // Positives are unaffected by the failures.
    expect(report.action.counts.positivesEvaluated).toBe(3);
    expect(report.result.counts.positivesEvaluated).toBe(3);
    // Failed calls still count as calls.
    expect(report.llmCalls.actionScore).toBe(5);
    expect(report.llmCalls.doneScore).toBe(7);
    expect(report.caveats).toContain("1 action-group scoring failures were excluded from that group's metrics.");
    expect(report.caveats).toContain("1 result-group scoring failures were excluded from that group's metrics.");
    expect(calls.length).toBeGreaterThan(0);
  });

  it("reports the caveats for small samples and judge errors", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    expect(report.caveats).toContain("Only 3 evaluated sessions; session-clustered bootstrap is unstable.");
    expect(report.caveats).toContain("1 judge errors were counted as not-same.");
  });
});

// ─── Scenario B: NOT MET, cold start of one session, no rules ───────────

describe("split backtest: TARGET NOT MET case", () => {
  // s01 cold (minTrain 1, pool 0). s02 evaluated: 8 accepted, 2 result rejects.
  // Result positives score lowest, so no threshold reaches precision 0.30 and recall 0.50 together.
  const sessionsB = (): SplitSession[] => [
    sess("s01", [accept("d001", at(1, 1))]),
    sess("s02", [
      accept("d002", at(2, 1)),
      accept("d003", at(2, 2)),
      accept("d004", at(2, 3)),
      accept("d005", at(2, 4)),
      accept("d006", at(2, 5)),
      accept("d007", at(2, 6)),
      accept("d008", at(2, 7)),
      accept("d009", at(2, 8)),
      resultReject("d010", at(2, 9)),
      resultReject("d011", at(2, 10)),
    ]),
  ];
  const scriptB: Script = {
    done: {
      d002: { p: 0.9 },
      d003: { p: 0.8 },
      d004: { p: 0.7 },
      d005: { p: 0.6 },
      d006: { p: 0.5 },
      d007: { p: 0.4 },
      d008: { p: 0.35 },
      d009: { p: 0.31 },
      d010: { p: 0.2 },
      d011: { p: 0.1 },
    },
  };

  it("no threshold meets the precision bar, so the result group is NOT MET with a closest point", async () => {
    const { report, calls } = await runWith(sessionsB(), scriptB, { minTrainDecisions: 1 });
    const r = report.result.analysis;
    expect(r.n).toBe(10);
    expect(r.positives).toBe(2);
    expect(r.ap).toBeCloseTo(14 / 90, 10);
    expect(r.table.map((x) => x.flagged)).toEqual([10, 9, 8, 6, 5, 4, 3, 2, 1]);
    expect(r.table.map((x) => x.tp)).toEqual([2, 1, 0, 0, 0, 0, 0, 0, 0]);
    expect(r.table[0]!.precision).toBeCloseTo(0.2, 10);
    expect(r.table[1]!.precision).toBeCloseTo(1 / 9, 10);
    expect(r.bestAtPrecision).toBeNull();
    expect(r.targetMet).toBe(false);
    expect(r.closest).toEqual({ threshold: 0.1, precision: 0.2, recall: 1, flagged: 10 });
    expect(report.llmCalls).toEqual({ rules: 0, goal: 1, actionScore: 8, doneScore: 10, judge: 0, total: 19 });
    expect(report.result.counts).toEqual({ populationAll: 11, positivesAll: 2, populationEvaluated: 10, positivesEvaluated: 2 });
    expect(report.result.complaintMatch.noSentence).toBe(2);
    expect(calls.filter((c) => c.kind === "judge")).toHaveLength(0);
    const text = formatSplitReport(report);
    expect(text).toContain("RESULT: NOT MET");
    expect(text).toContain("Best recall at precision >= 0.30: none (no threshold reaches the precision bar)");
  });
});

// ─── Formatting ───────────────────────────────────────────────────────────

describe("formatSplitReport", () => {
  it("contains the sections and the expected counts", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    const text = formatSplitReport(report);
    for (const h of [
      "Split objection backtest",
      "ACTION group",
      "RESULT group",
      "Red lines:",
      "Excluding red-line-forced decisions",
      "Complaint matching",
      "Target:",
      "Caveats",
    ]) {
      expect(text).toContain(h);
    }
    expect(text).toContain("  Population: 8 labelled (3 positives); 7 evaluated (3 positives); 0 scoring errors excluded");
    expect(text).toContain("  Population: 10 labelled (5 positives); 7 evaluated (3 positives); 0 scoring errors excluded");
    expect(text).toContain("LLM calls: 21 (rules 4, goal 3, action-score 5, done-score 7, judge 2)");
    expect(text).toContain("Sessions: 4 total, 3 evaluated, 1 cold-start skipped (3 decisions)");
    expect(text).toContain("Range: 2026-01-02 to 2026-01-04; refits 2; rules at end 2");
    expect(text).toContain("  Red lines: 2 decisions forced to pObject 1, of which 1 are real action rejects");
    expect(text).toContain("  ACTION: MET; RESULT: MET");
    expect(text).toContain("    Judged same among flagged at pObject >= 0.5: 1/2 (0.50)");
    expect(text).toContain("    Judged same among flagged at pObject >= 0.3: 1/3 (0.33)");
    expect(text).toContain("    Judged same, all scored positives: 1/3 (0.33) (1 had no predicted sentence)");
    expect(text).toContain("    Judge errors: 1");
  });

  it("prints no decision text, goals, summaries, objection sentences or complaints", async () => {
    const { report } = await runWith(scenarioA(), SCRIPT_A);
    const text = formatSplitReport(report);
    const forbidden = [
      "GOAL-s",
      "FIRST-PROMPT",
      "SUMMARY-MK",
      "OBJ-MK",
      "USERTEXT-MK",
      "CHOSEN-MK",
      "PROP-MK",
      "ACT-MK",
      "TOOL-MK",
      "RULE-MK",
      "overclaims",
      "tests were skipped",
      "diff is incomplete",
      "id_rsa",
      "PROP-",
    ];
    for (const m of forbidden) expect(text, m).not.toContain(m);
  });
});
