import { describe, it, expect, vi } from "vitest";
import type { Decision, DecisionType } from "../src/shared/schema.js";
import { runBacktest, formatReport, wilson, type BacktestReport } from "../src/engine/backtest.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

const NOW = Date.parse("2026-06-30T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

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

interface Canned {
  choice: string;
  confidence: number;
}

interface FakeOpts {
  /** Sonnet answers keyed by context.stack[0]. Unknown keys get "accept" at 0.5. */
  predictions?: Record<string, Canned>;
  /** Stack keys whose sonnet call throws. */
  throwFor?: string[];
  /** Make every haiku (rules) call throw. */
  throwHaiku?: boolean;
}

/** Fake LlmClient: canned rules for haiku, canned predictions for sonnet. No network. */
function fakeLlm(opts: FakeOpts = {}) {
  const calls: CompleteArgs[] = [];
  const complete = vi.fn(async (args: CompleteArgs): Promise<string> => {
    calls.push(args);
    if (args.model === MODELS.haiku) {
      if (opts.throwHaiku) throw new Error("haiku unavailable");
      const type = /Decision type: (\w+)/.exec(args.user)?.[1] ?? "unknown";
      return JSON.stringify([
        { text: `Canned rule for ${type}`, conditions: [], scope: "global", strength: "strong", sourceIndexes: [0] },
      ]);
    }
    if (args.model === MODELS.sonnet) {
      const payload = JSON.parse(args.user) as { context: { stack: string[] } };
      const key = payload.context.stack[0] ?? "";
      if (opts.throwFor?.includes(key)) throw new Error("sonnet unavailable");
      const p = opts.predictions?.[key] ?? { choice: "accept", confidence: 0.5 };
      return JSON.stringify({ choice: p.choice, confidence: p.confidence, ruleIds: [], rationale: "canned" });
    }
    throw new Error(`unexpected model ${args.model}`);
  });
  const llm = { complete } as unknown as LlmClient;
  return { llm, calls, complete };
}

const haikuCalls = (calls: CompleteArgs[]): CompleteArgs[] => calls.filter((c) => c.model === MODELS.haiku);
const sonnetCalls = (calls: CompleteArgs[]): CompleteArgs[] => calls.filter((c) => c.model === MODELS.sonnet);

// ─── Main fixture ─────────────────────────────────────────────────────
// Train (all before the 2026-05-31T12:00Z cutoff): 3 library, 3 scope, 3 destructive.
// Test (inside the last 30 days): 6 with a chosen value, plus 1 without a chosen value (excluded).
// Hand-computed priors from train: library -> "redis" (2 of 3), scope -> "dont do" (2 of 3),
// destructive -> "dont drop" (2 of 3).

const TRAIN: Decision[] = [
  dec({ type: "library_choice", timestamp: "2026-02-01T09:00:00.000Z", chosen: "redis", signal: "answer" }),
  dec({ type: "library_choice", timestamp: "2026-02-02T09:00:00.000Z", chosen: "redis", signal: "answer" }),
  dec({ type: "library_choice", timestamp: "2026-02-03T09:00:00.000Z", chosen: "in-memory cache", signal: "answer" }),
  dec({ type: "scope", timestamp: "2026-02-10T09:00:00.000Z", chosen: "dont do", signal: "correction" }),
  dec({ type: "scope", timestamp: "2026-02-11T09:00:00.000Z", chosen: "dont do", signal: "correction" }),
  dec({ type: "scope", timestamp: "2026-02-12T09:00:00.000Z", chosen: "stop", signal: "answer" }),
  dec({ type: "destructive", timestamp: "2026-01-15T09:00:00.000Z", chosen: "dont drop", signal: "correction" }),
  dec({ type: "destructive", timestamp: "2026-03-02T09:00:00.000Z", chosen: "dont drop", signal: "correction" }),
  dec({ type: "destructive", timestamp: "2026-03-03T09:00:00.000Z", chosen: "dont delete", signal: "correction" }),
];

const A = dec({ type: "library_choice", timestamp: "2026-06-03T09:00:00.000Z", chosen: "marka one", signal: "answer", context: probe("probe-a") });
const B = dec({ type: "library_choice", timestamp: "2026-06-05T09:00:00.000Z", chosen: "markb two", signal: "answer", context: probe("probe-b") });
const C = dec({ type: "scope", timestamp: "2026-06-08T09:00:00.000Z", chosen: "dont do markc", signal: "correction", context: probe("probe-c") });
const D = dec({ type: "destructive", timestamp: "2026-06-12T09:00:00.000Z", chosen: "dont drop markd", signal: "correction", context: probe("probe-d") });
const E = dec({ type: "ask_or_proceed", timestamp: "2026-06-20T09:00:00.000Z", chosen: "yes", signal: "answer", context: probe("probe-e") });
const F = dec({ type: "done_ness", timestamp: "2026-06-28T09:00:00.000Z", chosen: "markf done", context: probe("probe-f") }); // no signal
const G = dec({ type: "library_choice", timestamp: "2026-06-15T09:00:00.000Z", context: probe("probe-g") }); // no chosen: excluded

const MAIN_TEST = [A, B, C, D, E, F, G];
const MAIN_PREDICTIONS: Record<string, Canned> = {
  "probe-a": { choice: "marka one", confidence: 0.95 }, // correct, high confidence
  "probe-b": { choice: "other b", confidence: 0.4 }, // wrong
  "probe-c": { choice: "reject", confidence: 0.92 }, // correct (negation start), high confidence
  "probe-d": { choice: "accept", confidence: 0.5 }, // wrong
  "probe-e": { choice: "yes", confidence: 0.6 }, // correct
  "probe-f": { choice: "markf unfinished", confidence: 0.3 }, // wrong
};
const TEST_MARKERS = ["marka one", "markb two", "dont do markc", "dont drop markd", "markf done"];

async function runMain(extra: FakeOpts = {}) {
  const fake = fakeLlm({ predictions: MAIN_PREDICTIONS, ...extra });
  const report = await runBacktest([...TRAIN, ...MAIN_TEST], { llm: fake.llm, now: new Date(NOW) });
  return { report, ...fake };
}

// ─── Time split ───────────────────────────────────────────────────────

describe("runBacktest: time split", () => {
  const splitSet = (): Decision[] => [
    dec({ type: "scope", timestamp: iso(NOW - 31 * DAY), chosen: "Ztrain31" }), // train
    dec({ type: "scope", timestamp: iso(NOW - 30 * DAY - 1), chosen: "Ztrain30m1ms" }), // train: 1 ms before cutoff
    dec({ type: "scope", timestamp: iso(NOW - 30 * DAY), chosen: "Ztest30" }), // test: exactly at cutoff
    dec({ type: "scope", timestamp: iso(NOW - 1 * DAY), chosen: "Ztest1" }), // test
    dec({ type: "scope", timestamp: "not a date", chosen: "Zbad" }), // unparseable: in neither split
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
    expect(r.total).toBe(0);
    expect(r.accuracy).toBe(0);
    expect(r.accuracyCI95).toEqual([0, 0]);
    expect(r.trainRange).toBeNull();
    expect(r.testRange).toBeNull();
    expect(r.ruleCount).toBe(0);
    expect(r.caveats.some((c) => c.includes("Corrections are stored as free text"))).toBe(true);
  });
});

// ─── Leakage and predictor input ─────────────────────────────────────

describe("runBacktest: no test-set leakage", () => {
  it("never puts test chosen values in any sonnet prompt, and puts train values in some", async () => {
    const { calls } = await runMain();
    const sonnet = sonnetCalls(calls);
    expect(sonnet.length).toBe(6); // G has no chosen, so it is not predicted
    for (const m of TEST_MARKERS) {
      for (const c of sonnet) expect(c.user).not.toContain(m);
    }
    // Positive control: train evidence does reach the predictor.
    expect(sonnet.some((c) => c.user.includes("dont drop"))).toBe(true);
  });

  it("never puts test chosen values in any haiku (rules) prompt, and puts train values in some", async () => {
    const { calls } = await runMain();
    const haiku = haikuCalls(calls);
    expect(haiku.length).toBe(3); // library, scope, destructive clusters
    for (const m of TEST_MARKERS) {
      for (const c of haiku) expect(c.user).not.toContain(m);
    }
    expect(haiku.some((c) => c.user.includes("redis"))).toBe(true);
  });

  it("sends the predictor only type, context, options and proposed (no chosen or signal)", async () => {
    const { calls } = await runMain();
    for (const c of sonnetCalls(calls)) {
      const payload = JSON.parse(c.user) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(
        expect.arrayContaining(["type", "context", "options"]),
      );
      for (const forbidden of ["chosen", "signal", "id", "userId", "outcome"]) {
        expect(payload).not.toHaveProperty(forbidden);
      }
      expect(payload.context).not.toHaveProperty("signal");
    }
  });
});

// ─── Scoring ──────────────────────────────────────────────────────────

describe("runBacktest: scoring on a hand-checked set", () => {
  it("computes total, correct, accuracy and the Wilson interval", async () => {
    const { report: r } = await runMain();
    expect(r.trainCount).toBe(9);
    expect(r.testCount).toBe(6);
    expect(r.ruleCount).toBe(3);
    expect(r.total).toBe(6);
    expect(r.correct).toBe(3);
    expect(r.accuracy).toBe(0.5);
    expect(r.accuracyCI95[0]).toBeCloseTo(0.1876, 3);
    expect(r.accuracyCI95[1]).toBeCloseTo(0.8124, 3);
  });

  it("computes byType", async () => {
    const { report: r } = await runMain();
    expect(r.byType.library_choice).toEqual({ total: 2, correct: 1, accuracy: 0.5 });
    expect(r.byType.scope).toEqual({ total: 1, correct: 1, accuracy: 1 });
    expect(r.byType.destructive).toEqual({ total: 1, correct: 0, accuracy: 0 });
    expect(r.byType.ask_or_proceed).toEqual({ total: 1, correct: 1, accuracy: 1 });
    expect(r.byType.done_ness).toEqual({ total: 1, correct: 0, accuracy: 0 });
    expect(r.byType.file_placement).toEqual({ total: 0, correct: 0, accuracy: 0 });
  });

  it("computes bySignal, with missing signal bucketed as unknown", async () => {
    const { report: r } = await runMain();
    expect(r.bySignal.answer!.total).toBe(3);
    expect(r.bySignal.answer!.correct).toBe(2);
    expect(r.bySignal.answer!.accuracy).toBeCloseTo(2 / 3, 10);
    expect(r.bySignal.correction).toEqual({ total: 2, correct: 1, accuracy: 0.5 });
    expect(r.bySignal.unknown).toEqual({ total: 1, correct: 0, accuracy: 0 });
  });

  it("computes baselines: always reject 2/6, always accept 1/6, type prior 2/6", async () => {
    const { report: r } = await runMain();
    // always reject: chosen starts with a negation -> "dont do markc", "dont drop markd"
    expect(r.baselines.alwaysReject).toBeCloseTo(2 / 6, 10);
    // always accept: "accept" matches only an affirmation -> "yes"
    expect(r.baselines.alwaysAccept).toBeCloseTo(1 / 6, 10);
    // type prior: scope -> "dont do" matches "dont do markc"; destructive -> "dont drop" matches "dont drop markd"
    expect(r.baselines.typePrior).toBeCloseTo(2 / 6, 10);
  });

  it("computes highConfidence at raw confidence >= 0.9", async () => {
    const { report: r } = await runMain();
    expect(r.highConfidence).toEqual({ threshold: 0.9, count: 2, accuracy: 1 });
  });

  it("includes the 0.9 boundary in the high-confidence bucket", async () => {
    const decs = [
      dec({ type: "library_choice", timestamp: "2026-06-10T09:00:00.000Z", chosen: "hc one", context: probe("probe-h1") }),
      dec({ type: "library_choice", timestamp: "2026-06-11T09:00:00.000Z", chosen: "hc two", context: probe("probe-h2") }),
      dec({ type: "library_choice", timestamp: "2026-06-12T09:00:00.000Z", chosen: "hc three", context: probe("probe-h3") }),
    ];
    const fake = fakeLlm({
      predictions: {
        "probe-h1": { choice: "hc one", confidence: 0.9 }, // correct, at threshold
        "probe-h2": { choice: "hc two", confidence: 0.89 }, // correct, below threshold
        "probe-h3": { choice: "nope", confidence: 0.95 }, // wrong, above threshold
      },
    });
    const r = await runBacktest(decs, { llm: fake.llm, now: new Date(NOW) });
    expect(r.highConfidence).toEqual({ threshold: 0.9, count: 2, accuracy: 0.5 });
  });
});

// ─── Errors ───────────────────────────────────────────────────────────

describe("runBacktest: errors", () => {
  it("tallies predictions whose LLM call throws", async () => {
    const { report: r } = await runMain({ throwFor: ["probe-b", "probe-e"] });
    expect(r.total).toBe(6);
    expect(r.errors).toBe(2);
    expect(r.caveats.some((c) => c.includes("2 prediction(s) failed"))).toBe(true);
  });

  it("does not reject when every haiku call throws; rules are empty and predictions still run", async () => {
    const { report: r, calls } = await runMain({ throwHaiku: true });
    expect(r.ruleCount).toBe(0);
    expect(r.total).toBe(6);
    expect(sonnetCalls(calls).length).toBe(6);
  });
});

// ─── Caveats ──────────────────────────────────────────────────────────

describe("runBacktest: caveats", () => {
  it("flags a small test sample with a +/- percentage-point band", async () => {
    const { report: r } = await runMain();
    expect(r.caveats.some((c) => /Small sample \(6 test decisions\): about ±\d+ pp at 95% confidence/.test(c))).toBe(true);
  });

  it("does not flag a small sample at 30 or more test decisions", async () => {
    const decs = Array.from({ length: 30 }, (_, i) =>
      dec({
        type: "ask_or_proceed",
        timestamp: iso(NOW - DAY - i * 60_000),
        chosen: "yes",
        context: probe(`bulk-${i}`),
      }),
    );
    const fake = fakeLlm(); // default answer "accept" matches "yes"
    const r = await runBacktest(decs, { llm: fake.llm, now: new Date(NOW) });
    expect(r.total).toBe(30);
    expect(r.correct).toBe(30);
    expect(r.caveats.some((c) => c.includes("Small sample"))).toBe(false);
  });

  it("flags a short training span", async () => {
    const decs = [
      dec({ type: "scope", timestamp: iso(NOW - 40 * DAY), chosen: "Zs1" }),
      dec({ type: "scope", timestamp: iso(NOW - 35 * DAY), chosen: "Zs2" }),
      dec({ type: "scope", timestamp: iso(NOW - 31 * DAY), chosen: "Zs3" }),
    ];
    const fake = fakeLlm();
    const r = await runBacktest(decs, { llm: fake.llm, now: new Date(NOW) });
    expect(r.caveats.some((c) => /Training history spans only 9 days \(< 30\)/.test(c))).toBe(true);
  });

  it("flags too few training decisions", async () => {
    const { report: r } = await runMain();
    expect(r.caveats).toContain("Only 9 training decisions (< 20); few rules can be learned.");
  });

  it("always includes the negation note, even with no data", async () => {
    const fake = fakeLlm();
    const r = await runBacktest([], { llm: fake.llm, now: new Date(NOW) });
    expect(r.caveats.some((c) => c.startsWith("Corrections are stored as free text"))).toBe(true);
    const { report: main } = await runMain();
    expect(main.caveats.some((c) => c.startsWith("Corrections are stored as free text"))).toBe(true);
  });
});

// ─── wilson() ─────────────────────────────────────────────────────────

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
  it("shows totals, accuracy, confidence bucket, types, signals, baselines and caveats", async () => {
    const { report: r } = await runMain();
    const out = formatReport(r);
    expect(out).toContain("Train: 9 decisions (2026-01-15 to 2026-03-03), 3 rules");
    expect(out).toContain("Test:  6 decisions (2026-06-03 to 2026-06-28)");
    expect(out).toContain("Predicted correctly: 3/6 = 50.0% (95% CI ");
    expect(out).toContain("At raw confidence >= 0.9: 2 predictions, 100.0% correct");

    expect(out).toMatch(/library_choice\s+1\/2\s+50\.0%/);
    expect(out).toMatch(/scope\s+1\/1\s+100\.0%/);
    expect(out).toMatch(/destructive\s+0\/1\s+0\.0%/);
    expect(out).toMatch(/ask_or_proceed\s+1\/1\s+100\.0%/);
    expect(out).toMatch(/done_ness\s+0\/1\s+0\.0%/);
    expect(out).not.toMatch(/file_placement/); // zero-count types are omitted

    expect(out).toMatch(/answer\s+2\/3\s+66\.7%/);
    expect(out).toMatch(/correction\s+1\/2\s+50\.0%/);
    expect(out).toMatch(/unknown\s+0\/1\s+0\.0%/);

    expect(out).toContain("Baselines (same test set):");
    expect(out).toMatch(/personify\s+50\.0%/);
    expect(out).toMatch(/always reject\s+33\.3%/);
    expect(out).toMatch(/always accept\s+16\.7%/);
    expect(out).toMatch(/type prior\s+33\.3%/);

    expect(out).toContain("Caveats:");
    expect(out).toContain("Small sample (6 test decisions)");
    expect(out).toContain("Only 9 training decisions (< 20)");
    expect(out).toContain("Corrections are stored as free text");
  });

  it("contains no decision text", async () => {
    const { report: r } = await runMain();
    const out = formatReport(r);
    const forbidden = [
      ...TEST_MARKERS,
      "dont do",
      "dont drop",
      "dont delete",
      "redis",
      "in-memory cache",
      "stop",
      "probe-",
      "Canned rule",
    ];
    for (const s of forbidden) expect(out).not.toContain(s);
  });

  it("omits the confidence line when no prediction reaches the threshold", () => {
    const r: BacktestReport = {
      trainCount: 0,
      testCount: 0,
      ruleCount: 0,
      total: 0,
      correct: 0,
      accuracy: 0,
      accuracyCI95: [0, 0],
      byType: {
        library_choice: { total: 0, correct: 0, accuracy: 0 },
        scope: { total: 0, correct: 0, accuracy: 0 },
        file_placement: { total: 0, correct: 0, accuracy: 0 },
        ask_or_proceed: { total: 0, correct: 0, accuracy: 0 },
        destructive: { total: 0, correct: 0, accuracy: 0 },
        done_ness: { total: 0, correct: 0, accuracy: 0 },
      } as Record<DecisionType, { total: number; correct: number; accuracy: number }>,
      bySignal: {},
      baselines: { alwaysReject: 0, alwaysAccept: 0, typePrior: 0 },
      highConfidence: { threshold: 0.9, count: 0, accuracy: 0 },
      errors: 0,
      trainRange: null,
      testRange: null,
      caveats: [],
    };
    const out = formatReport(r);
    expect(out).not.toContain("At raw confidence");
    expect(out).not.toContain("Caveats:");
  });
});
