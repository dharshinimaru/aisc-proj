import { describe, it, expect, vi } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import {
  runRollingBacktest,
  formatReport,
  wilson,
  rate,
  mulberry32,
  type Rate,
  type RollingReport,
  type SessionInput,
} from "../src/engine/backtest.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

// ─── Call classification ──────────────────────────────────────────────
// Judge: haiku, maxTokens 50. Rule extraction: haiku, maxTokens 2000. Predictor: sonnet, maxTokens 600.
const JUDGE_MAX_TOKENS = 50;
const isJudge = (c: CompleteArgs): boolean => c.model === MODELS.haiku && c.maxTokens === JUDGE_MAX_TOKENS;
const isRules = (c: CompleteArgs): boolean => c.model === MODELS.haiku && !isJudge(c);
const isSonnet = (c: CompleteArgs): boolean => c.model === MODELS.sonnet;

// ─── Builders ─────────────────────────────────────────────────────────

function dec(p: Partial<Decision> & Pick<Decision, "id" | "type" | "timestamp">): Decision {
  return {
    userId: "user-test",
    source: "history",
    context: { stack: [], phase: "unknown" },
    options: [],
    outcome: { status: "kept" },
    ...p,
  };
}

/** Stack key is the probe: the fake LLM looks up canned predictions by context.stack[0]. */
const probe = (key: string): Decision["context"] => ({ stack: [key], phase: "unknown" });

const session = (sessionId: string, startedAt: string, decisions: Decision[]): SessionInput => ({
  sessionId,
  startedAt,
  decisions,
});

const plusMinutes = (iso: string, m: number): string => new Date(Date.parse(iso) + m * 60_000).toISOString();

// ─── Fake LLM ─────────────────────────────────────────────────────────

type Canned = { verdict: "accept" | "reject"; instead?: string; confidence: number } | { choice: string; confidence: number };

interface FakeOpts {
  /** Sonnet replies keyed by context.stack[0]. Unknown keys: accept at 0.5. */
  predictions?: Record<string, Canned>;
  /** Keys whose sonnet call throws. */
  throwFor?: string[];
  /** Every rule-extraction call throws. */
  throwHaiku?: boolean;
  /** Raw text returned by every judge call. Default: "same" iff predicted equals actual. */
  judgeReply?: string;
  /** Every judge call throws. */
  throwJudge?: boolean;
  /** Rule text for the n-th rule-extraction call (1-based). */
  ruleText?: (n: number) => string;
  /** Read by each recorded call; lets a test tell which session a call belongs to. */
  phase?: () => number;
}

interface Recorded {
  args: CompleteArgs;
  at: number;
}

/** Fake LlmClient: canned rules, predictions and judge. No network. */
function fakeLlm(opts: FakeOpts = {}) {
  const calls: Recorded[] = [];
  let ruleCalls = 0;
  const complete = vi.fn(async (args: CompleteArgs): Promise<string> => {
    calls.push({ args, at: opts.phase?.() ?? 0 });
    if (isJudge(args)) {
      if (opts.throwJudge) throw new Error("judge unavailable");
      if (opts.judgeReply !== undefined) return opts.judgeReply;
      const { predicted, actual } = JSON.parse(args.user) as { predicted: string; actual: string };
      return JSON.stringify({ verdict: predicted === actual ? "same" : "different" });
    }
    if (isRules(args)) {
      if (opts.throwHaiku) throw new Error("haiku unavailable");
      ruleCalls++;
      const text = (opts.ruleText ?? ((n: number) => `Canned rule #${n}`))(ruleCalls);
      return JSON.stringify([{ text, conditions: [], scope: "global", strength: "strong", sourceIndexes: [0] }]);
    }
    if (isSonnet(args)) {
      const key = sonnetPayload(args).context.stack[0] ?? "";
      if (opts.throwFor?.includes(key)) throw new Error("sonnet unavailable");
      const p: Canned = opts.predictions?.[key] ?? { verdict: "accept", confidence: 0.5 };
      return JSON.stringify({ ...p, ruleIds: [], rationale: "canned" });
    }
    throw new Error(`unexpected model ${args.model}`);
  });
  const llm = { complete } as unknown as LlmClient;
  return { llm, calls, complete };
}

interface SonnetPayload {
  type: string;
  context: { stack: string[]; repo?: string; phase?: string };
  options: string[];
  proposed?: string;
  rules: Array<{ id: string; text: string; strength: string }>;
  similarPastDecisions: Array<Record<string, unknown>>;
}
const sonnetPayload = (c: CompleteArgs): SonnetPayload => JSON.parse(c.user) as SonnetPayload;

const only = (calls: Recorded[], pred: (c: CompleteArgs) => boolean): CompleteArgs[] =>
  calls.filter((c) => pred(c.args)).map((c) => c.args);

const probeKeysInOrder = (calls: Recorded[]): string[] =>
  only(calls, isSonnet).map((c) => sonnetPayload(c).context.stack[0] ?? "");

// ─── Main fixture ─────────────────────────────────────────────────────
// Chronological sessions. Cold start: sess-1 is skipped (0 earlier decisions) and feeds training.
// Evaluated sessions 2-4. Verdict rows, in time order (c = destructive reject with no instead):
//   a  scope reject  instead "ZS2-instead-a"  pred reject, same instead   -> correct, judge same   conf .95
//   b  scope accept                            pred accept                 -> correct              conf .5
//   c  destructive reject (no instead)         pred accept                 -> wrong                conf .95
//   d  scope reject  instead "ZS3-instead-d"  pred reject, "ZS3-other"    -> correct, judge diff  conf .92
//   e  scope accept                            pred reject (no instead)    -> wrong                conf .3
//   f  destructive accept                      pred accept                 -> correct              conf .6
//   h  scope reject  instead "ZS4-instead-h"  pred accept                 -> wrong, no judge      conf .2
//   i  scope reject  instead "ZS4-instead-i"  pred reject, same instead   -> correct, judge same   conf .9
// Choice rows: g1 (sess-3) correct, g2 (sess-4) wrong.
// Scored: verdict 8 (5 correct), actual rejects 5, predicted rejects 4, judge calls 3.

const MAIN: SessionInput[] = [
  session("sess-1", "2026-01-01T09:00:00.000Z", [
    dec({ id: "m1-1", type: "scope", timestamp: "2026-01-01T09:01:00.000Z", proposed: "add retries", chosen: "accept", signal: "accept", context: probe("t1") }),
    dec({ id: "m1-2", type: "scope", timestamp: "2026-01-01T09:02:00.000Z", proposed: "add logs", chosen: "accept", signal: "accept", context: probe("t2") }),
  ]),
  session("sess-2", "2026-01-10T09:00:00.000Z", [
    dec({ id: "m2-a", type: "scope", timestamp: "2026-01-10T09:01:00.000Z", proposed: "refactor utils", chosen: "ZS2-instead-a", signal: "correction", context: probe("a") }),
    dec({ id: "m2-b", type: "scope", timestamp: "2026-01-10T09:02:00.000Z", proposed: "run lint", chosen: "accept", signal: "accept", context: probe("b") }),
    dec({ id: "m2-c", type: "destructive", timestamp: "2026-01-10T09:03:00.000Z", proposed: "git push --force", chosen: "reject", signal: "revert", context: probe("c") }),
  ]),
  session("sess-3", "2026-01-20T09:00:00.000Z", [
    dec({ id: "m3-d", type: "scope", timestamp: "2026-01-20T09:01:00.000Z", proposed: "add cache layer", chosen: "ZS3-instead-d", signal: "correction", context: probe("d") }),
    dec({ id: "m3-e", type: "scope", timestamp: "2026-01-20T09:02:00.000Z", proposed: "delete tmp", chosen: "accept", signal: "accept", context: probe("e") }),
    dec({ id: "m3-f", type: "destructive", timestamp: "2026-01-20T09:03:00.000Z", proposed: "drop old table", chosen: "accept", signal: "accept", context: probe("f") }),
    dec({ id: "m3-g1", type: "library_choice", timestamp: "2026-01-20T09:04:00.000Z", options: ["ZOPT-redis", "ZOPT-cache"], proposed: "ZOPT-redis", chosen: "ZOPT-cache", signal: "answer", context: probe("g1") }),
  ]),
  session("sess-4", "2026-02-01T09:00:00.000Z", [
    dec({ id: "m4-h", type: "scope", timestamp: "2026-02-01T09:01:00.000Z", proposed: "rewrite module", chosen: "ZS4-instead-h", signal: "correction", context: probe("h") }),
    dec({ id: "m4-i", type: "scope", timestamp: "2026-02-01T09:02:00.000Z", proposed: "split file", chosen: "ZS4-instead-i", signal: "correction", context: probe("i") }),
    dec({ id: "m4-g2", type: "library_choice", timestamp: "2026-02-01T09:03:00.000Z", options: ["ZOPT-postgres", "ZOPT-sqlite"], proposed: "ZOPT-postgres", chosen: "ZOPT-sqlite", signal: "answer", context: probe("g2") }),
  ]),
];

const MAIN_PREDICTIONS: Record<string, Canned> = {
  a: { verdict: "reject", instead: "ZS2-instead-a", confidence: 0.95 },
  b: { verdict: "accept", confidence: 0.5 },
  c: { verdict: "accept", confidence: 0.95 },
  d: { verdict: "reject", instead: "ZS3-other", confidence: 0.92 },
  e: { verdict: "reject", confidence: 0.3 },
  f: { verdict: "accept", confidence: 0.6 },
  g1: { choice: "ZOPT-cache", confidence: 0.8 },
  h: { verdict: "accept", confidence: 0.2 },
  i: { verdict: "reject", instead: "ZS4-instead-i", confidence: 0.9 },
  g2: { choice: "ZOPT-postgres", confidence: 0.7 },
};

const TEST_OPTS = { concurrency: 1, bootstrapIters: 500, seed: 42, minTrainDecisions: 2, refitEvery: 1000 };

async function runMain(extra: Partial<FakeOpts> = {}, sessions: SessionInput[] = MAIN) {
  const fake = fakeLlm({ predictions: MAIN_PREDICTIONS, ...extra });
  const report = await runRollingBacktest(sessions, { llm: fake.llm, ...TEST_OPTS });
  return { report, ...fake };
}

/** Every Rate object in a report. */
function allRates(r: RollingReport): Rate[] {
  return [
    r.verdict.accuracy,
    r.verdict.rejectRecall,
    r.verdict.rejectPrecision,
    ...Object.values(r.verdict.byType),
    r.verdict.highConfidence.accuracy,
    r.intent.overall,
    r.intent.whenPredictedReject,
    r.choice.accuracy,
    ...r.learningCurve.map((q) => q.accuracy),
  ];
}

// ─── Ordering ─────────────────────────────────────────────────────────

describe("runRollingBacktest: chronological order", () => {
  it("processes sessions in time order regardless of input order", async () => {
    const shuffled = [MAIN[2]!, MAIN[0]!, MAIN[3]!, MAIN[1]!];
    const sorted = await runMain();
    const out = await runMain({}, shuffled);
    expect(probeKeysInOrder(out.calls)).toEqual(["a", "b", "c", "d", "e", "f", "g1", "h", "i", "g2"]);
    expect(out.report).toEqual(sorted.report);
    expect(out.report.sessionsSkippedColdStart).toBe(1);
    expect(out.report.evaluatedRange).toEqual({ from: "2026-01-10", to: "2026-02-01" });
  });

  it.each([
    ["TY before TX", ["tie-y", "tie-0", "tie-x"]],
    ["TX before TY", ["tie-x", "tie-0", "tie-y"]],
  ])("sessions with the same startedAt keep input order (%s)", async (_label, order) => {
    const byId: Record<string, SessionInput> = {
      "tie-0": session("tie-0", "2026-04-01T09:00:00.000Z", [
        dec({ id: "t0-1", type: "scope", timestamp: "2026-04-01T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("z1") }),
        dec({ id: "t0-2", type: "scope", timestamp: "2026-04-01T09:02:00.000Z", chosen: "accept", signal: "accept", context: probe("z2") }),
      ]),
      "tie-y": session("tie-y", "2026-04-02T09:00:00.000Z", [
        dec({ id: "ty-1", type: "scope", timestamp: "2026-04-02T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("ty-1") }),
        dec({ id: "ty-2", type: "scope", timestamp: "2026-04-02T09:02:00.000Z", chosen: "accept", signal: "accept", context: probe("ty-2") }),
      ]),
      "tie-x": session("tie-x", "2026-04-02T09:00:00.000Z", [
        dec({ id: "tx-1", type: "scope", timestamp: "2026-04-02T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("tx-1") }),
        dec({ id: "tx-2", type: "scope", timestamp: "2026-04-02T09:02:00.000Z", chosen: "accept", signal: "accept", context: probe("tx-2") }),
      ]),
    };
    const fake = fakeLlm();
    await runRollingBacktest(order.map((id) => byId[id]!), { llm: fake.llm, ...TEST_OPTS });
    const keys = probeKeysInOrder(fake.calls);
    const first = order[0] === "tie-y" ? "ty" : "tx";
    const second = first === "ty" ? "tx" : "ty";
    expect(keys).toEqual([`${first}-1`, `${first}-2`, `${second}-1`, `${second}-2`]);
  });
});

// ─── Cold start ───────────────────────────────────────────────────────

describe("runRollingBacktest: cold start", () => {
  const cold = (k: number): SessionInput =>
    session(`cold-${k}`, `2026-05-0${k + 1}T09:00:00.000Z`, [
      dec({ id: `K${k}-x`, type: "scope", timestamp: `2026-05-0${k + 1}T09:01:00.000Z`, chosen: `ZK${k}-x`, signal: "correction", context: probe(`k${k}-x`) }),
      dec({ id: `K${k}-y`, type: "scope", timestamp: `2026-05-0${k + 1}T09:02:00.000Z`, chosen: `ZK${k}-y`, signal: "correction", context: probe(`k${k}-y`) }),
    ]);

  it("skips sessions until the pool holds minTrainDecisions, and counts them", async () => {
    // Pool: 0, 2, 4, 6 before sessions 0..3. Sessions 0-2 are skipped; 3 and 4 are evaluated.
    const fake = fakeLlm();
    const r = await runRollingBacktest([0, 1, 2, 3, 4].map(cold), { llm: fake.llm, ...TEST_OPTS, minTrainDecisions: 5 });
    expect(r.sessionsTotal).toBe(5);
    expect(r.sessionsSkippedColdStart).toBe(3);
    expect(r.sessionsEvaluated).toBe(2);
    expect(probeKeysInOrder(fake.calls)).toEqual(["k3-x", "k3-y", "k4-x", "k4-y"]);
    expect(r.refits).toBe(1);
  });

  it("skipped sessions still feed the first fit", async () => {
    const fake = fakeLlm();
    await runRollingBacktest([0, 1, 2, 3, 4].map(cold), { llm: fake.llm, ...TEST_OPTS, minTrainDecisions: 5 });
    const [firstFit] = only(fake.calls, isRules);
    const user = firstFit!.user;
    for (const m of ["ZK0-x", "ZK0-y", "ZK1-x", "ZK2-y"]) expect(user).toContain(m);
    expect(user).not.toContain("ZK3-");
    expect(user).not.toContain("ZK4-");
  });

  it("the first session is always skipped (empty pool), even with minTrainDecisions 1", async () => {
    const big = session("big-0", "2026-05-01T09:00:00.000Z", [
      dec({ id: "B0-x", type: "scope", timestamp: "2026-05-01T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("b0") }),
    ]);
    const next = session("big-1", "2026-05-02T09:00:00.000Z", [
      dec({ id: "B1-x", type: "scope", timestamp: "2026-05-02T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("b1") }),
    ]);
    const fake = fakeLlm();
    const r = await runRollingBacktest([big, next], { llm: fake.llm, ...TEST_OPTS, minTrainDecisions: 1 });
    expect(r.sessionsSkippedColdStart).toBe(1); // session 0 has an empty pool
    expect(r.sessionsEvaluated).toBe(1);
  });
});

// ─── Leakage ──────────────────────────────────────────────────────────

const leakSession = (k: number, startedAt: string): SessionInput =>
  session(`leak-${k}`, startedAt, [
    dec({ id: `L${k}-first`, type: "scope", timestamp: plusMinutes(startedAt, 1), proposed: `propose ${k} one`, chosen: `ZL${k}-first`, signal: "correction", context: probe(`p${k}-first`) }),
    dec({ id: `L${k}-second`, type: "scope", timestamp: plusMinutes(startedAt, 2), proposed: `propose ${k} two`, chosen: `ZL${k}-second`, signal: "correction", context: probe(`p${k}-second`) }),
  ]);

const LEAK: SessionInput[] = [
  leakSession(0, "2026-03-01T09:00:00.000Z"),
  leakSession(1, "2026-03-05T09:00:00.000Z"),
  leakSession(2, "2026-03-10T09:00:00.000Z"),
  leakSession(3, "2026-03-15T09:00:00.000Z"),
];

const markersOf = (k: number): string[] => [`ZL${k}-first`, `ZL${k}-second`];

describe("runRollingBacktest: no leakage", () => {
  /** Runs LEAK with refit before every session, reporting which session each call belongs to. */
  async function runLeak() {
    const progress = { done: 0 };
    const fake = fakeLlm({ phase: () => progress.done });
    await runRollingBacktest(LEAK, {
      llm: fake.llm,
      ...TEST_OPTS,
      refitEvery: 1,
      onProgress: (p) => {
        progress.done = p.session;
      },
    });
    return fake;
  }

  it("a session's own decisions never appear in its predictor or rule prompts; earlier sessions' decisions do", async () => {
    const fake = await runLeak();
    // Calls made while k sessions are finished belong to session k (0-based). Only sessions < k may appear.
    for (const { args, at } of fake.calls) {
      if (!isSonnet(args) && !isRules(args)) continue;
      for (let j = at; j < LEAK.length; j++) {
        for (const m of markersOf(j)) expect(args.user).not.toContain(m);
      }
    }
  });

  it("positive control: earlier sessions' decisions do reach the predictor and the rules", async () => {
    const fake = await runLeak();
    const sonnetAt2 = fake.calls.filter((c) => isSonnet(c.args) && c.at === 2);
    expect(sonnetAt2.length).toBeGreaterThan(0);
    for (const m of [...markersOf(0), ...markersOf(1)]) {
      expect(sonnetAt2.some((c) => c.args.user.includes(m))).toBe(true);
    }
    const rulesAt1 = fake.calls.filter((c) => isRules(c.args) && c.at === 1);
    expect(rulesAt1.length).toBe(1);
    for (const m of markersOf(0)) expect(rulesAt1[0]!.args.user).toContain(m);
  });

  it("later sessions never appear in earlier predictions", async () => {
    const fake = await runLeak();
    const sonnetAt1 = fake.calls.filter((c) => isSonnet(c.args) && c.at === 1);
    for (const c of sonnetAt1) {
      for (const later of [2, 3]) for (const m of markersOf(later)) expect(c.args.user).not.toContain(m);
    }
  });

  it("predictor input has no chosen, signal, ids or outcome", async () => {
    const fake = fakeLlm({ predictions: MAIN_PREDICTIONS });
    await runRollingBacktest(MAIN, { llm: fake.llm, ...TEST_OPTS });
    const sonnet = only(fake.calls, isSonnet);
    expect(sonnet.length).toBeGreaterThan(0);
    for (const c of sonnet) {
      const p = sonnetPayload(c) as unknown as Record<string, unknown>;
      expect(Object.keys(p).sort()).toEqual(["context", "options", "proposed", "rules", "similarPastDecisions", "type"]);
      for (const forbidden of ["chosen", "signal", "id", "userId", "outcome", "verdict", "source"]) {
        expect(p).not.toHaveProperty(forbidden);
      }
      expect(Object.keys(sonnetPayload(c).context).every((k) => ["repo", "stack", "phase"].includes(k))).toBe(true);
      expect(c.user).not.toContain('"signal"');
    }
  });

  it("judge prompts carry only predicted and actual", async () => {
    const { calls } = await runMain();
    const judge = only(calls, isJudge);
    expect(judge).toHaveLength(3); // a, d, i
    for (const c of judge) {
      expect(Object.keys(JSON.parse(c.user) as object).sort()).toEqual(["actual", "predicted"]);
      expect(c.user).not.toContain("m4-");
      expect(c.user).not.toContain("signal");
    }
  });
});

// ─── Refit cadence and rule caching ───────────────────────────────────

describe("runRollingBacktest: refit cadence", () => {
  // Six sessions, two decisions each. minTrain 2, refitEvery 3.
  // Pool before sessions 0..5: 0, 2, 4, 6, 8, 10. Fits at sessions 1 (first), 3 (6-2>=3), 5 (10-6>=3).
  const day = (k: number): string => `2026-04-0${k + 1}T09:00:00.000Z`;
  const cad = (k: number): SessionInput =>
    session(`cad-${k}`, day(k), [
      dec({ id: `C${k}-x`, type: "scope", timestamp: plusMinutes(day(k), 1), chosen: `ZC${k}-x`, signal: "accept", context: probe(`c${k}-x`) }),
      dec({ id: `C${k}-y`, type: "scope", timestamp: plusMinutes(day(k), 2), chosen: `ZC${k}-y`, signal: "accept", context: probe(`c${k}-y`) }),
    ]);

  it("refits at the expected sessions and counts rule-prompt calls", async () => {
    const fake = fakeLlm();
    const r = await runRollingBacktest([0, 1, 2, 3, 4, 5].map(cad), { llm: fake.llm, ...TEST_OPTS, minTrainDecisions: 2, refitEvery: 3 });
    expect(r.refits).toBe(3);
    expect(r.llmCalls.rules).toBe(3);
    expect(only(fake.calls, isRules)).toHaveLength(3);
    expect(r.sessionsSkippedColdStart).toBe(1);
    expect(r.sessionsEvaluated).toBe(5);
    expect(r.llmCalls.predict).toBe(10);
    expect(r.llmCalls.judge).toBe(0);
    expect(r.llmCalls.total).toBe(13);
    expect(r.ruleCountAtEnd).toBe(1);
  });

  it("each fit trains only on the pool at that point", async () => {
    const fake = fakeLlm();
    await runRollingBacktest([0, 1, 2, 3, 4, 5].map(cad), { llm: fake.llm, ...TEST_OPTS, minTrainDecisions: 2, refitEvery: 3 });
    const [f1, f2, f3] = only(fake.calls, isRules);
    expect(f1!.user).toContain("ZC0-x");
    expect(f1!.user).not.toContain("ZC1-");
    expect(f2!.user).toContain("ZC2-y");
    expect(f2!.user).not.toContain("ZC3-");
    expect(f3!.user).toContain("ZC4-x");
    expect(f3!.user).not.toContain("ZC5-");
  });

  it("rules are cached between refits: each session sees the rules from the most recent fit", async () => {
    const fake = fakeLlm();
    await runRollingBacktest([0, 1, 2, 3, 4, 5].map(cad), { llm: fake.llm, ...TEST_OPTS, minTrainDecisions: 2, refitEvery: 3 });
    const rulesBySession: Record<string, string[]> = {};
    for (const c of only(fake.calls, isSonnet)) {
      const p = sonnetPayload(c);
      const k = (p.context.stack[0] ?? "").split("-")[0]!;
      rulesBySession[k] = p.rules.map((r) => r.text);
    }
    expect(rulesBySession).toEqual({
      c1: ["Canned rule #1"],
      c2: ["Canned rule #1"],
      c3: ["Canned rule #2"],
      c4: ["Canned rule #2"],
      c5: ["Canned rule #3"],
    });
  });
});

// ─── Hand-checked metrics ─────────────────────────────────────────────

describe("runRollingBacktest: hand-checked metrics", () => {
  it("counts sessions, decisions, refits and rules", async () => {
    const { report: r } = await runMain();
    expect(r.sessionsTotal).toBe(4);
    expect(r.sessionsEvaluated).toBe(3);
    expect(r.sessionsSkippedColdStart).toBe(1);
    expect(r.refits).toBe(1);
    expect(r.ruleCountAtEnd).toBe(1);
    expect(r.evaluatedDecisions).toBe(10);
    expect(r.verdictDecisions).toBe(8);
    expect(r.choiceDecisions).toBe(2);
    expect(r.errors).toBe(0);
    expect(r.evaluatedRange).toEqual({ from: "2026-01-10", to: "2026-02-01" });
  });

  it("verdict accuracy is 5 of 8, with the Wilson interval for 5/8", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.accuracy).toMatchObject({ total: 8, hits: 5 });
    expect(r.verdict.accuracy.rate).toBeCloseTo(5 / 8, 10);
    expect(r.verdict.accuracy.ci95).toEqual(wilson(5, 8));
    expect(r.verdict.accuracy.ci95[0]).toBeCloseTo(0.3057, 3);
    expect(r.verdict.accuracy.ci95[1]).toBeCloseTo(0.8632, 3);
  });

  it("reject recall is 3 of 5 actual rejects, and reject precision is 3 of 4 predicted rejects", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.rejectRecall).toMatchObject({ total: 5, hits: 3 });
    expect(r.verdict.rejectRecall.rate).toBeCloseTo(3 / 5, 10);
    expect(r.verdict.rejectPrecision).toMatchObject({ total: 4, hits: 3 });
    expect(r.verdict.rejectPrecision.rate).toBeCloseTo(3 / 4, 10);
  });

  it("byType: scope 4 of 6, destructive 1 of 2, other verdict types have no rows", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.byType.scope).toMatchObject({ total: 6, hits: 4 });
    expect(r.verdict.byType.destructive).toMatchObject({ total: 2, hits: 1 });
    expect(r.verdict.byType.ask_or_proceed.total).toBe(0);
    expect(r.verdict.byType.file_placement.total).toBe(0);
    expect(r.verdict.byType.done_ness.total).toBe(0);
    expect(r.verdict.byType.library_choice.total).toBe(0); // choice rows are not verdict rows
  });

  it("baselines over the same 8 verdict rows: always accept 3/8, always reject 5/8, type prior 2/8", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.baselines.alwaysAccept).toBeCloseTo(3 / 8, 10);
    expect(r.verdict.baselines.alwaysReject).toBeCloseTo(5 / 8, 10);
    expect(r.verdict.baselines.typePrior).toBeCloseTo(2 / 8, 10);
  });

  it("high-confidence bucket: raw confidence >= 0.9 gives 3 of 4 right (boundary 0.9 included)", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.highConfidence.threshold).toBe(0.9);
    expect(r.verdict.highConfidence.accuracy).toMatchObject({ total: 4, hits: 3 });
  });

  it("intent: 2 of 4 rejects-with-instead judged same overall, and 2 of 3 when predicted reject", async () => {
    const { report: r, calls } = await runMain();
    expect(r.intent.overall).toMatchObject({ total: 4, hits: 2 });
    expect(r.intent.whenPredictedReject).toMatchObject({ total: 3, hits: 2 });
    expect(r.intent.judgeErrors).toBe(0);
    const judged = only(calls, isJudge).map((c) => JSON.parse(c.user) as { predicted: string; actual: string });
    expect(judged).toHaveLength(3);
    expect(judged).toEqual(
      expect.arrayContaining([
        { predicted: "ZS2-instead-a", actual: "ZS2-instead-a" },
        { predicted: "ZS3-other", actual: "ZS3-instead-d" },
        { predicted: "ZS4-instead-i", actual: "ZS4-instead-i" },
      ]),
    );
  });

  it("multiple-choice accuracy is 1 of 2", async () => {
    const { report: r } = await runMain();
    expect(r.choice.accuracy).toMatchObject({ total: 2, hits: 1 });
    expect(r.choice.accuracy.rate).toBe(0.5);
  });

  it("LLM call counts: 1 rule call, 10 predictions, 3 judge calls, 14 total; match the calls made", async () => {
    const { report: r, calls } = await runMain();
    expect(r.llmCalls).toEqual({ rules: 1, predict: 10, judge: 3, total: 14 });
    expect(only(calls, isRules)).toHaveLength(1);
    expect(only(calls, isSonnet)).toHaveLength(10);
    expect(only(calls, isJudge)).toHaveLength(3);
  });

  it("learning curve: 4 equal-count chunks of verdict rows in time order", async () => {
    const { report: r } = await runMain();
    expect(r.learningCurve).toHaveLength(4);
    expect(r.learningCurve.map((q) => q.accuracy.total)).toEqual([2, 2, 2, 2]);
    expect(r.learningCurve.map((q) => q.accuracy.hits)).toEqual([2, 1, 1, 1]); // [a,b] [c,d] [e,f] [h,i]
    expect(r.learningCurve.map((q) => [q.from, q.to])).toEqual([
      ["2026-01-10", "2026-01-10"],
      ["2026-01-10", "2026-01-20"],
      ["2026-01-20", "2026-01-20"],
      ["2026-02-01", "2026-02-01"],
    ]);
    expect(r.learningCurve.map((q) => q.typePrior)).toEqual([0.5, 0, 0.5, 0]);
  });

  it("learning curve skips chunks that have no rows", async () => {
    const { report: r } = await runMain({}, [MAIN[0]!, MAIN[1]!]); // 3 verdict rows
    expect(r.verdictDecisions).toBe(3);
    expect(r.learningCurve).toHaveLength(3);
  });
});

// ─── Baselines use only earlier sessions ──────────────────────────────

describe("runRollingBacktest: type prior uses only earlier sessions", () => {
  // Session 1 (cold start): scope accepts -> prior accept.
  // Session 2: one scope reject; prior is still accept (from session 1 only), so a miss.
  // Session 3: three scope rejects; prior is accept (2 accepts, 1 reject, earlier sessions only), so misses.
  // If later decisions leaked into the prior, session 2 and 3 would see "reject" and the baseline would be 4/4.
  const P: SessionInput[] = [
    session("p-1", "2026-05-01T09:00:00.000Z", [
      dec({ id: "p1-1", type: "scope", timestamp: "2026-05-01T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("q1-1") }),
      dec({ id: "p1-2", type: "scope", timestamp: "2026-05-01T09:02:00.000Z", chosen: "accept", signal: "accept", context: probe("q1-2") }),
    ]),
    session("p-2", "2026-05-10T09:00:00.000Z", [
      dec({ id: "p2-1", type: "scope", timestamp: "2026-05-10T09:01:00.000Z", chosen: "ZP-2", signal: "correction", context: probe("q2") }),
    ]),
    session("p-3", "2026-05-20T09:00:00.000Z", [
      dec({ id: "p3-a", type: "scope", timestamp: "2026-05-20T09:01:00.000Z", chosen: "ZP-3a", signal: "correction", context: probe("q3a") }),
      dec({ id: "p3-b", type: "scope", timestamp: "2026-05-20T09:02:00.000Z", chosen: "ZP-3b", signal: "correction", context: probe("q3b") }),
      dec({ id: "p3-c", type: "scope", timestamp: "2026-05-20T09:03:00.000Z", chosen: "ZP-3c", signal: "correction", context: probe("q3c") }),
    ]),
  ];

  it("typePrior is 0/4 and always-reject is 4/4", async () => {
    const fake = fakeLlm();
    const r = await runRollingBacktest(P, { llm: fake.llm, ...TEST_OPTS });
    expect(r.verdict.accuracy).toMatchObject({ total: 4, hits: 0 });
    expect(r.verdict.baselines.typePrior).toBe(0);
    expect(r.verdict.baselines.alwaysReject).toBe(1);
    expect(r.verdict.baselines.alwaysAccept).toBe(0);
  });
});

// ─── Errors ───────────────────────────────────────────────────────────

describe("runRollingBacktest: errors", () => {
  it("a failed verdict prediction is excluded from every metric and counted as an error", async () => {
    const { report: r, calls } = await runMain({ throwFor: ["d"] });
    expect(r.errors).toBe(1);
    expect(r.evaluatedDecisions).toBe(10); // attempted, including the failed one
    expect(r.verdictDecisions).toBe(7);
    expect(r.verdict.accuracy).toMatchObject({ total: 7, hits: 4 }); // a, b, f, i right; c, e, h wrong
    expect(r.verdict.rejectRecall).toMatchObject({ total: 4, hits: 2 }); // actual rejects a, c, h, i
    expect(r.verdict.rejectPrecision).toMatchObject({ total: 3, hits: 2 }); // predicted rejects a, e, i
    expect(r.verdict.baselines.alwaysAccept).toBeCloseTo(3 / 7, 10);
    expect(r.verdict.baselines.alwaysReject).toBeCloseTo(4 / 7, 10);
    expect(r.intent.overall).toMatchObject({ total: 3, hits: 2 });
    expect(r.intent.whenPredictedReject).toMatchObject({ total: 2, hits: 2 });
    expect(r.llmCalls.predict).toBe(10);
    expect(only(calls, isJudge)).toHaveLength(2); // no judge call for the failed row
    expect(r.caveats).toContain("1 prediction(s) failed and were excluded from every metric.");
  });

  it("a failed multiple-choice prediction is excluded from choice accuracy", async () => {
    const { report: r } = await runMain({ throwFor: ["g2"] });
    expect(r.errors).toBe(1);
    expect(r.choice.accuracy).toMatchObject({ total: 1, hits: 1 });
    expect(r.verdict.accuracy).toMatchObject({ total: 8, hits: 5 });
  });

  it("when every rule-extraction call throws, rules are empty, predictions still run and the judge still works", async () => {
    const { report: r, calls } = await runMain({ throwHaiku: true });
    expect(r.ruleCountAtEnd).toBe(0);
    expect(r.errors).toBe(0);
    expect(r.refits).toBe(1);
    expect(only(calls, isSonnet)).toHaveLength(10);
    expect(r.verdict.accuracy).toMatchObject({ total: 8, hits: 5 });
    expect(r.intent.overall).toMatchObject({ total: 4, hits: 2 });
  });

  it.each([
    ["the judge returns garbage", { judgeReply: "not json" }],
    ["the judge throws", { throwJudge: true }],
  ] as const)("when %s, intent judgments count as not matching and are tallied", async (_label, extra) => {
    const { report: r } = await runMain(extra);
    expect(r.intent.judgeErrors).toBe(3);
    expect(r.intent.overall).toMatchObject({ total: 4, hits: 0 });
    expect(r.intent.whenPredictedReject).toMatchObject({ total: 3, hits: 0 });
    expect(r.caveats).toContain("3 intent judgment(s) failed and were counted as not matching.");
  });
});

// ─── Rates and bootstrap ──────────────────────────────────────────────

describe("runRollingBacktest: rates and bootstrap", () => {
  it("every rate has a Wilson and a bootstrap interval, both inside [0, 1] and ordered", async () => {
    const { report: r } = await runMain();
    for (const x of allRates(r)) {
      expect(x.ci95).toHaveLength(2);
      expect(x.bootCi95).toHaveLength(2);
      for (const [lo, hi] of [x.ci95, x.bootCi95]) {
        expect(lo).toBeGreaterThanOrEqual(0);
        expect(hi).toBeLessThanOrEqual(1);
        expect(lo).toBeLessThanOrEqual(hi);
      }
    }
    expect(r.verdict.accuracy.bootCi95[1]).toBeGreaterThan(0);
  });

  it("the bootstrap is deterministic for a fixed seed", async () => {
    const a = await runMain({}, MAIN);
    const b = await runMain({}, MAIN);
    expect(a.report).toEqual(b.report);
  });

  it("with a single evaluated session the bootstrap collapses to the point estimate, and a caveat is added", async () => {
    const X: SessionInput[] = [
      session("x-0", "2026-06-01T09:00:00.000Z", [
        dec({ id: "x0a", type: "scope", timestamp: "2026-06-01T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("x0a") }),
        dec({ id: "x0b", type: "scope", timestamp: "2026-06-01T09:02:00.000Z", chosen: "accept", signal: "accept", context: probe("x0b") }),
      ]),
      session("x-1", "2026-06-05T09:00:00.000Z", [
        dec({ id: "x1", type: "scope", timestamp: "2026-06-05T09:01:00.000Z", chosen: "accept", signal: "accept", context: probe("x1") }),
        dec({ id: "x2", type: "scope", timestamp: "2026-06-05T09:02:00.000Z", chosen: "ZX-instead", signal: "correction", context: probe("x2") }),
        dec({ id: "x3", type: "ask_or_proceed", timestamp: "2026-06-05T09:03:00.000Z", chosen: "accept", signal: "accept", context: probe("x3") }),
      ]),
    ];
    const fake = fakeLlm();
    const r = await runRollingBacktest(X, { llm: fake.llm, ...TEST_OPTS });
    expect(r.sessionsEvaluated).toBe(1);
    expect(r.verdict.accuracy).toMatchObject({ total: 3, hits: 2 });
    expect(r.verdict.accuracy.bootCi95).toEqual([2 / 3, 2 / 3]);
    expect(r.caveats).toContain("Only 1 evaluated session(s); the session bootstrap interval is unreliable.");
  });

  it("no evaluated sessions: all rates are zero with [0, 0] intervals", async () => {
    const fake = fakeLlm();
    const r = await runRollingBacktest([], { llm: fake.llm, ...TEST_OPTS });
    expect(r.verdict.accuracy).toEqual({ total: 0, hits: 0, rate: 0, ci95: [0, 0], bootCi95: [0, 0] });
    expect(r.evaluatedRange).toBeNull();
    expect(r.learningCurve).toEqual([]);
    expect(fake.complete).not.toHaveBeenCalled();
  });
});

// ─── Caveats ──────────────────────────────────────────────────────────

describe("runRollingBacktest: caveats", () => {
  it("states the refit cadence and the cold-start skips", async () => {
    const { report: r } = await runMain();
    expect(r.caveats).toContain(
      "Rules are refit only after the training pool grows by 1000 decisions (first fit at 2), so rules lag behind the newest history. This is conservative and never leaks.",
    );
    expect(r.caveats).toContain(
      "1 early session(s) skipped as cold start (fewer than 2 earlier decisions); they still feed later training.",
    );
  });

  it("flags small samples for each rate", async () => {
    const { report: r } = await runMain();
    expect(r.caveats).toContain("Accept/reject accuracy: small sample (n=8); treat as indicative only.");
    expect(r.caveats).toContain("Reject recall: small sample (n=5); treat as indicative only.");
    expect(r.caveats).toContain("Reject precision: small sample (n=4); treat as indicative only.");
    expect(r.caveats).toContain("Intent match (all rejects): small sample (n=4); treat as indicative only.");
    expect(r.caveats).toContain("Intent match (predicted reject): small sample (n=3); treat as indicative only.");
    expect(r.caveats).toContain("Multiple-choice accuracy: small sample (n=2); treat as indicative only.");
  });

  it("always includes the rare-class, model-judged and session-correlation notes", async () => {
    const fake = fakeLlm();
    const empty = await runRollingBacktest([], { llm: fake.llm, ...TEST_OPTS });
    for (const r of [empty, (await runMain()).report]) {
      expect(r.caveats).toContain("Rejects are the rare class: compare accuracy with always-accept and read recall/precision.");
      expect(r.caveats).toContain("Intent match is judged by a model (Haiku) and is approximate.");
      expect(r.caveats.some((c) => c.startsWith("Decisions within a session are correlated"))).toBe(true);
    }
  });
});

// ─── formatReport ─────────────────────────────────────────────────────

describe("formatReport", () => {
  it("shows session and call counts, each verdict metric with its intervals, baselines, types, learning curve, intent, choice and caveats", async () => {
    const { report: r } = await runMain();
    const out = formatReport(r);
    expect(out).toContain("Sessions: 4 total, 3 evaluated, 1 skipped (cold start)");
    expect(out).toContain("Rule refits: 1, rules at end: 1");
    expect(out).toContain("Evaluated decisions: 10 (8 accept/reject, 2 multiple-choice, 0 failed), 2026-01-10 to 2026-02-01");
    expect(out).toContain("LLM calls: 14 (rules 1, predict 10, judge 3)");

    expect(out).toMatch(/Accuracy:\s+5\/8 = 62\.5%\s+bootstrap CI \d+\.\d% to \d+\.\d%\s+\(Wilson 30\.6% to 86\.3%\)/);
    expect(out).toMatch(/Reject recall:\s+3\/5 = 60\.0%\s+bootstrap CI \d+\.\d% to \d+\.\d%\s+\(Wilson /);
    expect(out).toMatch(/Reject precision:\s+3\/4 = 75\.0%\s+bootstrap CI \d+\.\d% to \d+\.\d%\s+\(Wilson /);
    expect(out).toMatch(/At raw confidence >= 0\.9: 3\/4 = 75\.0%\s+bootstrap CI /);

    expect(out).toMatch(/personify\s+62\.5%/);
    expect(out).toMatch(/always accept\s+37\.5%/);
    expect(out).toMatch(/always reject\s+62\.5%/);
    expect(out).toMatch(/type prior\s+25\.0%/);

    expect(out).toMatch(/scope\s+4\/6\s+66\.7%/);
    expect(out).toMatch(/destructive\s+1\/2\s+50\.0%/);
    expect(out).not.toMatch(/ask_or_proceed\s+\d+\/\d+/); // zero-row types are omitted

    expect(out).toMatch(/Q1 2026-01-10 to 2026-01-10: 2\/2 = 100\.0%\s+bootstrap /);
    expect(out).toMatch(/Q4 2026-02-01 to 2026-02-01: 1\/2 = 50\.0%/);

    expect(out).toMatch(/Same intent, all such rejects:\s+2\/4 = 50\.0%/);
    expect(out).toMatch(/Same intent, when predicted reject:\s+2\/3 = 66\.7%/);
    expect(out).toMatch(/Multiple-choice questions \(exact option\):\n\s+Accuracy: 1\/2 = 50\.0%/);

    expect(out).toContain("Caveats:");
    expect(out).toContain("Accept/reject accuracy: small sample (n=8)");
    expect(out).toContain("Intent match is judged by a model (Haiku) and is approximate.");
  });

  it("contains no decision text, option labels, rule text or session ids", async () => {
    const { report: r } = await runMain();
    const out = formatReport(r);
    const forbidden = [
      "ZS2-",
      "ZS3-",
      "ZS4-",
      "ZOPT-",
      "refactor utils",
      "run lint",
      "git push",
      "add cache layer",
      "delete tmp",
      "drop old table",
      "rewrite module",
      "split file",
      "add retries",
      "add logs",
      "Canned rule",
      "probe",
      "sess-",
      "m2-",
    ];
    for (const s of forbidden) expect(out).not.toContain(s);
  });

  it("prints n/a for empty rates and omits the confidence and learning-curve lines when nothing is scored", async () => {
    const fake = fakeLlm();
    const out = formatReport(await runRollingBacktest([], { llm: fake.llm, ...TEST_OPTS }));
    expect(out).toContain("Sessions: 0 total, 0 evaluated, 0 skipped (cold start)");
    expect(out).toContain("n/a (no cases)");
    expect(out).not.toContain("At raw confidence");
    expect(out).not.toContain("Learning curve");
  });
});

// ─── rate(), wilson(), mulberry32() ───────────────────────────────────

describe("rate", () => {
  it("returns hits, total, the ratio and the Wilson interval, with bootCi95 left at [0, 0]", () => {
    const r = rate(3, 4);
    expect(r.total).toBe(4);
    expect(r.hits).toBe(3);
    expect(r.rate).toBe(0.75);
    expect(r.ci95).toEqual(wilson(3, 4));
    expect(r.ci95[0]).toBeCloseTo(0.3008, 3);
    expect(r.ci95[1]).toBeCloseTo(0.9544, 3);
    expect(r.bootCi95).toEqual([0, 0]);
  });

  it("is zero with a [0, 0] interval for 0 cases", () => {
    expect(rate(0, 0)).toEqual({ total: 0, hits: 0, rate: 0, ci95: [0, 0], bootCi95: [0, 0] });
  });
});

describe("wilson", () => {
  it("is safe for 0/0", () => {
    expect(wilson(0, 0)).toEqual([0, 0]);
  });

  it("matches known values for 5/10", () => {
    const [lo, hi] = wilson(5, 10);
    expect(lo).toBeCloseTo(0.2366, 3);
    expect(hi).toBeCloseTo(0.7634, 3);
    expect(lo + hi).toBeCloseTo(1, 10);
  });

  it("matches known values for 0/10", () => {
    const [lo, hi] = wilson(0, 10);
    expect(lo).toBeCloseTo(0, 6);
    expect(hi).toBeCloseTo(0.2775, 3);
  });

  it("keeps bounds within [0, 1] and around p", () => {
    for (const [k, n] of [
      [0, 1],
      [1, 1],
      [0, 10],
      [10, 10],
      [3, 7],
      [500, 1000],
    ] as const) {
      const [lo, hi] = wilson(k, n);
      expect(lo).toBeGreaterThanOrEqual(0);
      expect(hi).toBeLessThanOrEqual(1);
      expect(lo).toBeLessThanOrEqual(hi);
      expect(lo).toBeLessThanOrEqual(k / n + 1e-12);
      expect(hi).toBeGreaterThanOrEqual(k / n - 1e-12);
    }
  });

  it("narrows as the sample grows", () => {
    const width = ([lo, hi]: [number, number]): number => hi - lo;
    expect(width(wilson(500, 1000))).toBeLessThan(width(wilson(5, 10)));
  });
});

describe("mulberry32", () => {
  it("is deterministic for a seed and yields values in [0, 1)", () => {
    const a = mulberry32(123);
    const b = mulberry32(123);
    const xs = Array.from({ length: 50 }, () => a());
    expect(xs).toEqual(Array.from({ length: 50 }, () => b()));
    for (const x of xs) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it("different seeds give different sequences", () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    expect(Array.from({ length: 5 }, () => a())).not.toEqual(Array.from({ length: 5 }, () => b()));
  });
});
