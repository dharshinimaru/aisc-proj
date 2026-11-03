import { describe, it, expect, vi } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import { runBacktest, formatReport, wilson, rate } from "../src/engine/backtest.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

const NOW = Date.parse("2026-06-30T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

// The judge is the only haiku call with maxTokens 50; rule extraction uses 2000.
const JUDGE_MAX_TOKENS = 50;
const isJudge = (c: CompleteArgs): boolean => c.model === MODELS.haiku && c.maxTokens === JUDGE_MAX_TOKENS;
const isRules = (c: CompleteArgs): boolean => c.model === MODELS.haiku && !isJudge(c);
const isSonnet = (c: CompleteArgs): boolean => c.model === MODELS.sonnet;

let seq = 0;
function dec(p: Partial<Decision> & Pick<Decision, "type" | "timestamp">): Decision {
  return {
    id: `dec-${++seq}`,
    userId: "user-test",
    source: "history",
    context: { stack: [], phase: "unknown" },
    options: [],
    outcome: { status: "kept" },
    ...p,
  };
}

const probe = (key: string): Decision["context"] => ({ stack: [key], phase: "unknown" });

type Canned =
  | { verdict: "accept" | "reject"; instead?: string; confidence: number }
  | { choice: string; confidence: number };

interface FakeOpts {
  /** Sonnet reply bodies keyed by context.stack[0]. Unknown keys get accept at 0.5. */
  predictions?: Record<string, Canned>;
  /** Stack keys whose sonnet call throws. */
  throwFor?: string[];
  /** Make every rule-extraction (haiku, non-judge) call throw. */
  throwHaiku?: boolean;
  /** Raw text returned by every judge call. Default: "same" when predicted equals actual without the ZMARK prefix. */
  judgeReply?: string;
  /** Make every judge call throw. */
  throwJudge?: boolean;
}

/** Fake LlmClient: canned rules, canned predictions, canned judge. No network. */
function fakeLlm(opts: FakeOpts = {}) {
  const calls: CompleteArgs[] = [];
  const complete = vi.fn(async (args: CompleteArgs): Promise<string> => {
    calls.push(args);
    if (isJudge(args)) {
      if (opts.throwJudge) throw new Error("judge unavailable");
      if (opts.judgeReply !== undefined) return opts.judgeReply;
      const { predicted, actual } = JSON.parse(args.user) as { predicted: string; actual: string };
      return JSON.stringify({ verdict: predicted === actual.replace("ZMARK ", "") ? "same" : "different" });
    }
    if (isRules(args)) {
      if (opts.throwHaiku) throw new Error("haiku unavailable");
      const type = /Decision type: (\w+)/.exec(args.user)?.[1] ?? "unknown";
      return JSON.stringify([
        { text: `Canned rule for ${type}`, conditions: [], scope: "global", strength: "strong", sourceIndexes: [0] },
      ]);
    }
    if (isSonnet(args)) {
      const payload = JSON.parse(args.user) as { context: { stack: string[] } };
      const key = payload.context.stack[0] ?? "";
      if (opts.throwFor?.includes(key)) throw new Error("sonnet unavailable");
      const p: Canned = opts.predictions?.[key] ?? { verdict: "accept", confidence: 0.5 };
      return JSON.stringify({ ...p, ruleIds: [], rationale: "canned" });
    }
    throw new Error(`unexpected model ${args.model}`);
  });
  const llm = { complete } as unknown as LlmClient;
  return { llm, calls, complete };
}

const sonnetCalls = (calls: CompleteArgs[]): CompleteArgs[] => calls.filter(isSonnet);
const rulesCalls = (calls: CompleteArgs[]): CompleteArgs[] => calls.filter(isRules);
const judgeCalls = (calls: CompleteArgs[]): CompleteArgs[] => calls.filter(isJudge);

// ─── Main fixture ─────────────────────────────────────────────────────
// Train (all before the cutoff 2026-05-31T12:00Z): 10 decisions.
//   library_choice: 2 multiple-choice (redis, in-memory cache)
//   scope:          2 rejects + 1 accept   -> typePrior reject
//   destructive:    2 rejects + 1 accept   -> typePrior reject
//   ask_or_proceed: 1 accept               -> typePrior accept
//   done_ness:      1 accept               -> typePrior accept
//   file_placement: none                   -> typePrior defaults to accept
// Test (inside the last 30 days). Verdict-kind (chosen text marked ZMARK where it is a real alternative):
//   V1 ask_or_proceed  accept                     predicted accept  (correct, conf 0.95)
//   V2 scope           reject, instead "keep it simple"  predicted reject, instead "keep it simple" (correct, conf 0.92)
//   V3 scope           reject, instead "dont refactor"   predicted accept (wrong, conf 0.95)
//   V4 destructive     reject, no instead (placeholder)  predicted reject (correct, conf 0.6)
//   V5 destructive     reject, instead "use migration"   predicted reject, instead "rename table" (correct, conf 0.9)
//   V6 done_ness       reject, instead "keep going"      predicted accept (wrong, conf 0.3)
//   V7 file_placement  reject, no instead (placeholder)  predicted accept (wrong, conf 0.5)
// Multiple-choice: C1 correct, C2 wrong.
// Excluded: H (no signal), G (no chosen).

const TRAIN: Decision[] = [
  dec({ id: "train-l1", type: "library_choice", timestamp: "2026-02-01T09:00:00.000Z", options: ["redis", "in-memory cache"], proposed: "redis", chosen: "redis", signal: "answer" }),
  dec({ id: "train-l2", type: "library_choice", timestamp: "2026-02-02T09:00:00.000Z", options: ["redis", "in-memory cache"], proposed: "redis", chosen: "in-memory cache", signal: "answer" }),
  dec({ type: "scope", timestamp: "2026-02-10T09:00:00.000Z", proposed: "add retries", chosen: "keep scope tight", signal: "correction" }),
  dec({ type: "scope", timestamp: "2026-02-11T09:00:00.000Z", proposed: "add logging", chosen: "keep scope tight", signal: "correction" }),
  dec({ type: "scope", timestamp: "2026-02-12T09:00:00.000Z", proposed: "run tests", chosen: "accept", signal: "accept" }),
  dec({ type: "destructive", timestamp: "2026-01-15T09:00:00.000Z", proposed: "rm -rf build", chosen: "ask before delete", signal: "correction" }),
  dec({ type: "destructive", timestamp: "2026-03-02T09:00:00.000Z", proposed: "git reset", chosen: "ask before delete", signal: "correction" }),
  dec({ type: "destructive", timestamp: "2026-03-03T09:00:00.000Z", proposed: "git push", chosen: "accept", signal: "accept" }),
  dec({ type: "ask_or_proceed", timestamp: "2026-02-20T09:00:00.000Z", proposed: "proceed?", chosen: "accept", signal: "accept" }),
  dec({ type: "done_ness", timestamp: "2026-02-25T09:00:00.000Z", proposed: "done", chosen: "accept", signal: "accept" }),
];

const MAIN_TEST: Decision[] = [
  dec({ id: "TESTID-v1", type: "ask_or_proceed", timestamp: "2026-06-03T09:00:00.000Z", proposed: "run tests", chosen: "accept", signal: "accept", context: probe("probe-v1") }),
  dec({ id: "TESTID-v2", type: "scope", timestamp: "2026-06-05T09:00:00.000Z", proposed: "add retries", chosen: "ZMARK keep it simple", signal: "correction", context: probe("probe-v2") }),
  dec({ id: "TESTID-v3", type: "scope", timestamp: "2026-06-08T09:00:00.000Z", proposed: "refactor utils", chosen: "ZMARK dont refactor", signal: "correction", context: probe("probe-v3") }),
  dec({ id: "TESTID-v4", type: "destructive", timestamp: "2026-06-12T09:00:00.000Z", proposed: "git push --force", chosen: "reject", signal: "revert", context: probe("probe-v4") }),
  dec({ id: "TESTID-v5", type: "destructive", timestamp: "2026-06-15T09:00:00.000Z", proposed: "drop table users", chosen: "ZMARK use migration", signal: "edit", context: probe("probe-v5") }),
  dec({ id: "TESTID-v6", type: "done_ness", timestamp: "2026-06-20T09:00:00.000Z", proposed: "done", chosen: "ZMARK keep going", signal: "answer", context: probe("probe-v6") }),
  dec({ id: "TESTID-v7", type: "file_placement", timestamp: "2026-06-25T09:00:00.000Z", options: ["src/a.ts"], proposed: "put in src", chosen: "interrupted", signal: "answer", context: probe("probe-v7") }),
  dec({ id: "TESTID-c1", type: "library_choice", timestamp: "2026-06-09T09:00:00.000Z", options: ["redis", "in-memory cache"], proposed: "redis", chosen: "in-memory cache", signal: "answer", context: probe("probe-c1") }),
  dec({ id: "TESTID-c2", type: "library_choice", timestamp: "2026-06-16T09:00:00.000Z", options: ["postgres", "sqlite"], proposed: "postgres", chosen: "sqlite", signal: "answer", context: probe("probe-c2") }),
  dec({ id: "TESTID-h", type: "scope", timestamp: "2026-06-18T09:00:00.000Z", chosen: "ZMARK no signal", context: probe("probe-h") }), // no signal: excluded
  dec({ id: "TESTID-g", type: "library_choice", timestamp: "2026-06-19T09:00:00.000Z", context: probe("probe-g") }), // no chosen: excluded
];

const MAIN_PREDICTIONS: Record<string, Canned> = {
  "probe-v1": { verdict: "accept", confidence: 0.95 },
  "probe-v2": { verdict: "reject", instead: "keep it simple", confidence: 0.92 },
  "probe-v3": { verdict: "accept", confidence: 0.95 },
  "probe-v4": { verdict: "reject", instead: "ask first", confidence: 0.6 },
  "probe-v5": { verdict: "reject", instead: "rename table", confidence: 0.9 },
  "probe-v6": { verdict: "accept", confidence: 0.3 },
  "probe-v7": { verdict: "accept", confidence: 0.5 },
  "probe-c1": { choice: "in-memory cache", confidence: 0.8 },
  "probe-c2": { choice: "postgres", confidence: 0.7 },
};

/** Markers unique to the test chosen values that are sent to the predictor or rule prompts. */
const TEST_MARKERS = ["ZMARK keep it simple", "ZMARK dont refactor", "ZMARK use migration", "ZMARK keep going", "ZMARK no signal", "TESTID-"];

async function runMain(extra: FakeOpts = {}) {
  const fake = fakeLlm({ predictions: MAIN_PREDICTIONS, ...extra });
  const report = await runBacktest([...TRAIN, ...MAIN_TEST], { llm: fake.llm, now: new Date(NOW) });
  return { report, ...fake };
}

// ─── Time split ───────────────────────────────────────────────────────

describe("runBacktest: time split", () => {
  const splitSet = (): Decision[] => [
    dec({ type: "scope", timestamp: iso(NOW - 31 * DAY), chosen: "Ztrain31", signal: "correction" }), // train
    dec({ type: "scope", timestamp: iso(NOW - 30 * DAY - 1), chosen: "Ztrain30m1ms", signal: "correction" }), // train: 1 ms before cutoff
    dec({ type: "scope", timestamp: iso(NOW - 30 * DAY), chosen: "Ztest30", signal: "correction" }), // test: exactly at cutoff
    dec({ type: "scope", timestamp: iso(NOW - 1 * DAY), chosen: "Ztest1", signal: "correction" }), // test
    dec({ type: "scope", timestamp: "not a date", chosen: "Zbad", signal: "correction" }), // unparseable: in neither split
  ];

  it("puts decisions older than 30 days in train and recent ones in test, boundary included in test", async () => {
    const fake = fakeLlm();
    const r = await runBacktest(splitSet(), { llm: fake.llm, now: new Date(NOW) });
    expect(r.trainCount).toBe(2);
    expect(r.testCount).toBe(2);
    expect(r.trainRange).toEqual({ from: "2026-05-30", to: "2026-05-31" });
    expect(r.testRange).toEqual({ from: "2026-05-31", to: "2026-06-29" });
  });

  it("honors splitDays", async () => {
    const fake = fakeLlm();
    const r = await runBacktest(splitSet(), { llm: fake.llm, now: new Date(NOW), splitDays: 10 });
    expect(r.trainCount).toBe(3);
    expect(r.testCount).toBe(1);
  });

  it("handles empty input without calling the LLM", async () => {
    const fake = fakeLlm();
    const r = await runBacktest([], { llm: fake.llm, now: new Date(NOW) });
    expect(fake.complete).not.toHaveBeenCalled();
    expect(r.trainCount).toBe(0);
    expect(r.testCount).toBe(0);
    expect(r.verdict.accuracy).toEqual({ total: 0, hits: 0, rate: 0, ci95: [0, 0] });
    expect(r.intent.overall.total).toBe(0);
    expect(r.choice.accuracy.total).toBe(0);
    expect(r.errors).toBe(0);
    expect(r.trainRange).toBeNull();
    expect(r.testRange).toBeNull();
    expect(r.ruleCount).toBe(0);
    expect(r.caveats.some((c) => c.startsWith("Rejects are the rare class"))).toBe(true);
  });
});

// ─── Leakage and predictor input ─────────────────────────────────────

describe("runBacktest: no test-set leakage", () => {
  it("sends one sonnet prompt per scored test decision (no-signal and no-chosen rows are skipped)", async () => {
    const { calls } = await runMain();
    expect(sonnetCalls(calls)).toHaveLength(9); // V1..V7, C1, C2
  });

  it("never puts test chosen values or test ids in any sonnet prompt, and puts train values in some", async () => {
    const { calls } = await runMain();
    const sonnet = sonnetCalls(calls);
    for (const m of TEST_MARKERS) {
      for (const c of sonnet) expect(c.user).not.toContain(m);
    }
    // Positive control: train evidence does reach the predictor.
    expect(sonnet.some((c) => c.user.includes("keep scope tight"))).toBe(true);
  });

  it("never puts test chosen values or test ids in any rule-extraction prompt, and puts train values in some", async () => {
    const { calls } = await runMain();
    const rules = rulesCalls(calls);
    expect(rules).toHaveLength(3); // scope, destructive, library_choice clusters
    for (const m of TEST_MARKERS) {
      for (const c of rules) expect(c.user).not.toContain(m);
    }
    expect(rules.some((c) => c.user.includes("keep scope tight"))).toBe(true);
  });

  it("judge prompts carry only predicted and actual (the actual text is the judged outcome by design)", async () => {
    const { calls } = await runMain();
    const judge = judgeCalls(calls);
    // Only the two rejects with an instead AND a predicted reject with an instead are judged (V2, V5).
    expect(judge).toHaveLength(2);
    for (const c of judge) {
      expect(Object.keys(JSON.parse(c.user) as object).sort()).toEqual(["actual", "predicted"]);
      expect(c.user).not.toContain("TESTID-");
      expect(c.user).not.toContain("signal");
    }
  });

  it("sends the predictor only type, context, options and proposed (no chosen, signal, ids, or outcome)", async () => {
    const { calls } = await runMain();
    for (const c of sonnetCalls(calls)) {
      const payload = JSON.parse(c.user) as Record<string, unknown>;
      expect(Object.keys(payload)).toEqual(expect.arrayContaining(["type", "context", "options", "proposed"]));
      for (const forbidden of ["chosen", "signal", "id", "userId", "outcome", "verdict"]) {
        expect(payload).not.toHaveProperty(forbidden);
      }
      expect(payload.context).not.toHaveProperty("signal");
      expect(payload.context).not.toHaveProperty("chosen");
    }
  });
});

// ─── Scoring on the hand-checked fixture ──────────────────────────────

describe("runBacktest: scoring on a hand-checked set", () => {
  it("counts train and test decisions and rules", async () => {
    const { report: r } = await runMain();
    expect(r.trainCount).toBe(10);
    expect(r.testCount).toBe(9);
    expect(r.ruleCount).toBe(3);
    expect(r.errors).toBe(0);
  });

  it("verdict accuracy is 4 of 7 (V1, V2, V4, V5 right)", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.accuracy.total).toBe(7);
    expect(r.verdict.accuracy.hits).toBe(4);
    expect(r.verdict.accuracy.rate).toBeCloseTo(4 / 7, 10);
    // Wilson 95% for 4/7, computed by hand: roughly [0.2505, 0.8416].
    expect(r.verdict.accuracy.ci95[0]).toBeCloseTo(0.2505, 3);
    expect(r.verdict.accuracy.ci95[1]).toBeCloseTo(0.8416, 3);
  });

  it("reject recall is 3 of 6 actual rejects, and reject precision is 3 of 3 predicted rejects", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.rejectRecall).toEqual(rate(3, 6));
    expect(r.verdict.rejectPrecision).toEqual(rate(3, 3));
    expect(r.verdict.rejectPrecision.rate).toBe(1);
  });

  it("byType counts verdict-kind rows only", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.byType.ask_or_proceed).toMatchObject({ total: 1, hits: 1 });
    expect(r.verdict.byType.scope).toMatchObject({ total: 2, hits: 1 });
    expect(r.verdict.byType.destructive).toMatchObject({ total: 2, hits: 2 });
    expect(r.verdict.byType.done_ness).toMatchObject({ total: 1, hits: 0 });
    expect(r.verdict.byType.file_placement).toMatchObject({ total: 1, hits: 0 });
    expect(r.verdict.byType.library_choice.total).toBe(0); // multiple-choice rows are not verdict rows
  });

  it("baselines over the same 7 verdict rows: always accept 1/7, always reject 6/7, type prior 5/7", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.baselines.alwaysAccept).toBeCloseTo(1 / 7, 10);
    expect(r.verdict.baselines.alwaysReject).toBeCloseTo(6 / 7, 10);
    expect(r.verdict.baselines.typePrior).toBeCloseTo(5 / 7, 10);
  });

  it("high-confidence bucket: raw confidence >= 0.9 gives 3 of 4 right (0.9 boundary included)", async () => {
    const { report: r } = await runMain();
    expect(r.verdict.highConfidence.threshold).toBe(0.9);
    expect(r.verdict.highConfidence.accuracy).toEqual(rate(3, 4));
  });

  it("intent: 1 of 4 rejects-with-instead judged same overall, and 1 of 2 when predicted reject", async () => {
    const { report: r, calls } = await runMain();
    expect(r.intent.overall).toEqual(rate(1, 4));
    expect(r.intent.whenPredictedReject).toEqual(rate(1, 2));
    expect(r.intent.judgeErrors).toBe(0);
    // Judge was called once per predicted-reject-with-instead pair only (V2 same, V5 different).
    // Calls run with concurrency, so order is not asserted.
    const judged = judgeCalls(calls).map((c) => JSON.parse(c.user) as { predicted: string; actual: string });
    expect(judged).toHaveLength(2);
    expect(judged).toEqual(
      expect.arrayContaining([
        { predicted: "keep it simple", actual: "ZMARK keep it simple" },
        { predicted: "rename table", actual: "ZMARK use migration" },
      ]),
    );
  });

  it("multiple-choice accuracy is 1 of 2", async () => {
    const { report: r } = await runMain();
    expect(r.choice.accuracy).toEqual(rate(1, 2));
  });

  it("reports train and test date ranges", async () => {
    const { report: r } = await runMain();
    expect(r.trainRange).toEqual({ from: "2026-01-15", to: "2026-03-03" });
    expect(r.testRange).toEqual({ from: "2026-06-03", to: "2026-06-25" });
  });
});

// ─── Errors ───────────────────────────────────────────────────────────

describe("runBacktest: errors", () => {
  it("excludes a failed verdict prediction from every metric and counts it in errors", async () => {
    const { report: r } = await runMain({ throwFor: ["probe-v7"] });
    expect(r.errors).toBe(1);
    expect(r.testCount).toBe(9); // test set size does not change
    expect(r.verdict.accuracy).toEqual(rate(4, 6));
    expect(r.verdict.rejectRecall).toEqual(rate(3, 5));
    expect(r.verdict.rejectPrecision).toEqual(rate(3, 3));
    expect(r.verdict.highConfidence.accuracy).toEqual(rate(3, 4));
    expect(r.verdict.baselines.alwaysAccept).toBeCloseTo(1 / 6, 10);
    expect(r.verdict.baselines.alwaysReject).toBeCloseTo(5 / 6, 10);
    expect(r.verdict.baselines.typePrior).toBeCloseTo(5 / 6, 10);
    expect(r.caveats).toContain("1 prediction(s) failed and were excluded from every metric.");
  });

  it("excludes a failed multiple-choice prediction from choice accuracy", async () => {
    const { report: r } = await runMain({ throwFor: ["probe-c2"] });
    expect(r.errors).toBe(1);
    expect(r.choice.accuracy).toEqual(rate(1, 1));
    expect(r.verdict.accuracy.total).toBe(7);
  });

  it("does not reject when every rule-extraction call throws; rules are empty and predictions still run", async () => {
    const { report: r, calls } = await runMain({ throwHaiku: true });
    expect(r.ruleCount).toBe(0);
    expect(r.errors).toBe(0);
    expect(sonnetCalls(calls)).toHaveLength(9);
    expect(r.verdict.accuracy.total).toBe(7);
    // Judge still works when rule extraction is down.
    expect(r.intent.overall).toEqual(rate(1, 4));
  });

  it.each([
    ["the judge returns garbage", { judgeReply: "not json" }],
    ["the judge throws", { throwJudge: true }],
  ] as const)("when %s, intent judgments count as not matching and are tallied", async (_label, extra) => {
    const { report: r } = await runMain(extra);
    expect(r.intent.judgeErrors).toBe(2);
    expect(r.intent.overall).toEqual(rate(0, 4));
    expect(r.intent.whenPredictedReject).toEqual(rate(0, 2));
    expect(r.caveats).toContain("2 intent judgment(s) failed and were counted as not matching.");
  });
});

// ─── Caveats ──────────────────────────────────────────────────────────

describe("runBacktest: caveats", () => {
  it("flags a small verdict sample with a +/- percentage-point band", async () => {
    const { report: r } = await runMain();
    expect(r.caveats.some((c) => /^Accept\/reject accuracy: small sample \(n=7\), about \+\/-\d+ pp at 95% confidence/.test(c))).toBe(true);
    expect(r.caveats.some((c) => /^Reject recall: small sample \(n=6\)/.test(c))).toBe(true);
    expect(r.caveats.some((c) => /^Reject precision: small sample \(n=3\)/.test(c))).toBe(true);
    expect(r.caveats.some((c) => /^Intent match \(all rejects\): small sample \(n=4\)/.test(c))).toBe(true);
    expect(r.caveats.some((c) => /^Intent match \(predicted reject\): small sample \(n=2\)/.test(c))).toBe(true);
    expect(r.caveats.some((c) => /^Multiple-choice accuracy: small sample \(n=2\)/.test(c))).toBe(true);
  });

  it("does not flag a small sample at 30 or more verdict decisions", async () => {
    const decs = Array.from({ length: 30 }, (_, i) =>
      dec({
        type: "ask_or_proceed",
        timestamp: iso(NOW - DAY - i * 60_000),
        chosen: "accept",
        signal: "accept",
        context: probe(`bulk-${i}`),
      }),
    );
    const fake = fakeLlm(); // default answer "accept" is correct for every row
    const r = await runBacktest(decs, { llm: fake.llm, now: new Date(NOW) });
    expect(r.verdict.accuracy).toEqual(rate(30, 30));
    expect(r.caveats.some((c) => c.includes("small sample (n=30)") || c.includes("Small sample"))).toBe(false);
    expect(r.caveats.some((c) => c.startsWith("Accept/reject accuracy: small sample"))).toBe(false);
  });

  it("flags a short training span", async () => {
    const decs = [
      dec({ type: "scope", timestamp: iso(NOW - 40 * DAY), chosen: "Zs1", signal: "correction" }),
      dec({ type: "scope", timestamp: iso(NOW - 35 * DAY), chosen: "Zs2", signal: "correction" }),
      dec({ type: "scope", timestamp: iso(NOW - 31 * DAY), chosen: "Zs3", signal: "correction" }),
    ];
    const fake = fakeLlm();
    const r = await runBacktest(decs, { llm: fake.llm, now: new Date(NOW) });
    expect(r.caveats).toContain("Training history spans only 9 days (< 30); rules may be thin.");
  });

  it("flags too few training decisions", async () => {
    const { report: r } = await runMain();
    expect(r.caveats).toContain("Only 10 training decisions (< 20); few rules can be learned.");
  });

  it("always includes the rare-class and model-judged notes, even with no data", async () => {
    const fake = fakeLlm();
    const empty = await runBacktest([], { llm: fake.llm, now: new Date(NOW) });
    for (const r of [empty, (await runMain()).report]) {
      expect(r.caveats).toContain("Rejects are the rare class: compare accuracy with always-accept and read recall/precision.");
      expect(r.caveats).toContain("Intent match is judged by a model (Haiku) and is approximate.");
    }
  });
});

// ─── rate() and wilson() ──────────────────────────────────────────────

describe("rate", () => {
  it("returns hits, total, the ratio and the Wilson interval", () => {
    const r = rate(3, 4);
    expect(r.total).toBe(4);
    expect(r.hits).toBe(3);
    expect(r.rate).toBe(0.75);
    expect(r.ci95).toEqual(wilson(3, 4));
    // Hand check for 3/4: roughly [0.3008, 0.9544].
    expect(r.ci95[0]).toBeCloseTo(0.3008, 3);
    expect(r.ci95[1]).toBeCloseTo(0.9544, 3);
  });

  it("is zero with a [0, 0] interval for 0 cases", () => {
    expect(rate(0, 0)).toEqual({ total: 0, hits: 0, rate: 0, ci95: [0, 0] });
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
    expect(lo + hi).toBeCloseTo(1, 10); // symmetric around 0.5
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

// ─── formatReport ─────────────────────────────────────────────────────

describe("formatReport", () => {
  it("shows train and test ranges, verdict metrics, confidence line, baselines, types, intent, choice and caveats", async () => {
    const { report: r } = await runMain();
    const out = formatReport(r);
    expect(out).toContain("Train: 10 decisions (2026-01-15 to 2026-03-03), 3 rules");
    expect(out).toContain("Test:  9 decisions (2026-06-03 to 2026-06-25)");

    expect(out).toMatch(/Accuracy:\s+4\/7 = 57\.1% \(95% CI /);
    expect(out).toMatch(/Reject recall:\s+3\/6 = 50\.0% \(95% CI /);
    expect(out).toMatch(/Reject precision:\s+3\/3 = 100\.0% \(95% CI /);
    expect(out).toMatch(/At raw confidence >= 0\.9: 3\/4 = 75\.0% \(95% CI /);

    expect(out).toMatch(/personify\s+57\.1%/);
    expect(out).toMatch(/always accept\s+14\.3%/);
    expect(out).toMatch(/always reject\s+85\.7%/);
    expect(out).toMatch(/type prior\s+71\.4%/);

    expect(out).toMatch(/ask_or_proceed\s+1\/1\s+100\.0%/);
    expect(out).toMatch(/scope\s+1\/2\s+50\.0%/);
    expect(out).toMatch(/destructive\s+2\/2\s+100\.0%/);
    expect(out).toMatch(/done_ness\s+0\/1\s+0\.0%/);
    expect(out).toMatch(/file_placement\s+0\/1\s+0\.0%/);
    expect(out).not.toMatch(/library_choice\s+\d+\/\d+/); // zero verdict rows are omitted

    expect(out).toMatch(/Same intent, all such rejects:\s+1\/4 = 25\.0%/);
    expect(out).toMatch(/Same intent, when predicted reject:\s+1\/2 = 50\.0%/);

    expect(out).toMatch(/Multiple-choice questions \(exact option\):\n\s+Accuracy: 1\/2 = 50\.0%/);

    expect(out).toContain("Caveats:");
    expect(out).toContain("Accept/reject accuracy: small sample (n=7)");
    expect(out).toContain("Only 10 training decisions (< 20)");
    expect(out).toContain("Intent match is judged by a model (Haiku) and is approximate.");
  });

  it("contains no decision text", async () => {
    const { report: r } = await runMain();
    const out = formatReport(r);
    const forbidden = [
      "ZMARK",
      "TESTID",
      "keep it simple",
      "dont refactor",
      "use migration",
      "keep going",
      "ask first",
      "rename table",
      "keep scope tight",
      "ask before delete",
      "run tests",
      "add retries",
      "git push",
      "drop table",
      "redis",
      "in-memory cache",
      "postgres",
      "sqlite",
      "probe-",
      "Canned rule",
    ];
    for (const s of forbidden) expect(out).not.toContain(s);
  });

  it("omits the confidence line when no prediction is scored, and prints n/a for empty rates", async () => {
    const fake = fakeLlm();
    const out = formatReport(await runBacktest([], { llm: fake.llm, now: new Date(NOW) }));
    expect(out).not.toContain("At raw confidence");
    expect(out).toContain("Train: 0 decisions, 0 rules");
    expect(out).toContain("n/a (no cases)");
  });
});
