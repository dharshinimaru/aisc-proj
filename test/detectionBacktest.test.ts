import { describe, it, expect, vi } from "vitest";
import {
  averagePrecision,
  formatDetectionReport,
  runDetectionBacktest,
  TARGET_PRECISION,
  TARGET_RECALL,
  type DetectionReport,
  type DetectionSession,
} from "../src/engine/detectionBacktest.js";
import { MODELS, type LlmClient } from "../src/engine/llm.js";
import type { Decision } from "../src/shared/schema.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];
type Kind = "accept" | "reject" | "choice";
type CallKind = "rules" | "goal" | "score";
interface Logged {
  kind: CallKind;
  user: string;
}

// ─── Invented fixtures ────────────────────────────────────────────────

const ts = (day: number, minute: number): string =>
  `2026-01-${String(day).padStart(2, "0")}T09:${String(minute).padStart(2, "0")}:00.000Z`;
/** Session tag "sNN" maps to day NN of January 2026 (session start at 09:00). */
const startOf = (tag: string): string => `2026-01-${tag.slice(1)}T09:00:00.000Z`;

/**
 * accept: signal "accept" (y=0). reject: signal "correction" with chosen (y=1).
 * choice: signal "answer" with >=2 options (excluded from metrics).
 * Every proposed/chosen carries a unique marker so prompts can be audited for leakage.
 */
function dec(id: string, at: string, kind: Kind, proposed: string = `proposed-marker-${id}`): Decision {
  const extra =
    kind === "accept"
      ? { signal: "accept" as const }
      : kind === "reject"
        ? { signal: "correction" as const, chosen: `chosen-marker-${id}` }
        : { signal: "answer" as const, chosen: `chosen-marker-${id}` };
  return {
    id,
    userId: "u1",
    timestamp: at,
    source: "live",
    type: "scope",
    context: { repo: "repoA", stack: ["ts"], phase: "production" },
    options: kind === "choice" ? ["x", "y"] : ["a", "b"],
    proposed,
    outcome: { status: "kept" },
    ...extra,
  };
}

function sess(tag: string, decisions: Decision[]): DetectionSession {
  return {
    sessionId: `sess-${tag}`,
    startedAt: startOf(tag),
    decisions,
    firstPrompt: `FIRST-PROMPT-${tag} build the feature`,
    context: {},
  };
}

/**
 * Dataset D (chronological):
 *  s01 (cold start, pool of 3): d001 reject, d002 reject, d003 accept
 *  s02 (eval): d004 accept, d005 reject, d006 accept, d007 reject
 *  s03 (eval): d008 reject, d009 accept, d010 accept
 *  s04 (eval): d011 accept, d012 reject
 * Evaluated items: 9, positives 4 (d005, d007, d008, d012).
 */
function datasetD(): DetectionSession[] {
  return [
    sess("s01", [dec("d001", ts(1, 1), "reject"), dec("d002", ts(1, 2), "reject"), dec("d003", ts(1, 3), "accept")]),
    sess("s02", [
      dec("d004", ts(2, 1), "accept"),
      dec("d005", ts(2, 2), "reject"),
      dec("d006", ts(2, 3), "accept"),
      dec("d007", ts(2, 4), "reject"),
    ]),
    sess("s03", [dec("d008", ts(3, 1), "reject"), dec("d009", ts(3, 2), "accept"), dec("d010", ts(3, 3), "accept")]),
    sess("s04", [dec("d011", ts(4, 1), "accept"), dec("d012", ts(4, 2), "reject")]),
  ];
}

/** Canned pObject per evaluated decision of dataset D. */
const D_SCORES: Record<string, number> = {
  d004: 0.9,
  d005: 0.8,
  d006: 0.4,
  d007: 0.2,
  d008: 0.6,
  d009: 0.1,
  d010: 0.6,
  d011: 0.3,
  d012: 0.9,
};

const tsOf = new Map<string, string>(
  datasetD().flatMap((s) => s.decisions).map((d): [string, string] => [d.id, d.timestamp]),
);

const OPTS = { minTrainDecisions: 3, refitEvery: 4, concurrency: 1, bootstrapIters: 200, seed: 11 };

/**
 * Fake LLM routed by model/maxTokens:
 *  - sonnet            -> score call; answers from `scores` keyed by the "Proposed action:" marker
 *  - haiku, 120 tokens -> goal summary; answers `GOAL-sNN` from the FIRST-PROMPT tag
 *  - haiku, 2000 tok   -> rule extraction; answers "[]"
 * Unknown ids or unexpected prompts throw (so they surface as errors, failing the errors === 0 checks).
 */
function fakeWorld(scores: Record<string, number>, fail: string[] = []) {
  const log: Logged[] = [];
  const complete = vi.fn(async (args: CompleteArgs): Promise<string> => {
    const { model, user, maxTokens } = args;
    if (model === MODELS.sonnet) {
      log.push({ kind: "score", user });
      const m = /Proposed action: proposed-marker-(d\d{3})/.exec(user);
      if (!m) throw new Error("unexpected score prompt (no proposed marker)");
      const id = m[1]!;
      if (fail.includes(id)) throw new Error("fake provider failure");
      if (!(id in scores)) throw new Error(`no canned score for ${id}`);
      return JSON.stringify({ p_object: scores[id], ruleIds: [], rationale: "canned" });
    }
    if (model === MODELS.haiku && maxTokens === 120) {
      log.push({ kind: "goal", user });
      return `GOAL-${/FIRST-PROMPT-(s\d{2})/.exec(user)?.[1] ?? "unknown"}`;
    }
    if (model === MODELS.haiku && maxTokens === 2000) {
      log.push({ kind: "rules", user });
      return "[]";
    }
    throw new Error(`unexpected LLM call: ${model} maxTokens=${maxTokens}`);
  });
  return { llm: { complete } as unknown as LlmClient, complete, log };
}

async function runWith(
  sessions: DetectionSession[],
  scores: Record<string, number>,
  extra: Partial<Parameters<typeof runDetectionBacktest>[1]> = {},
  fail: string[] = [],
) {
  const world = fakeWorld(scores, fail);
  const report = await runDetectionBacktest(sessions, { llm: world.llm, ...OPTS, ...extra });
  return { report, ...world };
}

const markerIds = (prompt: string): Set<string> =>
  new Set([...prompt.matchAll(/(?:proposed|chosen)-marker-(d\d{3})/g)].map((m) => m[1]!));
const scoredId = (prompt: string): string => /Proposed action: proposed-marker-(d\d{3})/.exec(prompt)![1]!;

// ─── averagePrecision ─────────────────────────────────────────────────

describe("averagePrecision", () => {
  it("perfect ranking (all positives above all negatives) is 1", () => {
    expect(
      averagePrecision([
        { score: 0.9, y: 1 },
        { score: 0.8, y: 1 },
        { score: 0.3, y: 0 },
        { score: 0.1, y: 0 },
      ]),
    ).toBe(1);
  });

  it("worst ranking: positives at the bottom give 5/12", () => {
    // P=2. 0.9(0): seen1 tp0. 0.8(0): seen2 tp0. 0.2(1): seen3 tp1 -> (1/2)(1/3)=1/6.
    // 0.1(1): seen4 tp2 -> (1/2)(2/4)=1/4. Total 1/6+1/4 = 5/12.
    const ap = averagePrecision([
      { score: 0.9, y: 0 },
      { score: 0.8, y: 0 },
      { score: 0.2, y: 1 },
      { score: 0.1, y: 1 },
    ]);
    expect(ap).toBeCloseTo(5 / 12, 10);
  });

  it("a two-item tie is one threshold group: 0.5 regardless of input order", () => {
    // Group {0.5: y0, y1}: gTp=1, seen=2, tp=1 -> (1/1)(1/2)=0.5.
    expect(averagePrecision([{ score: 0.5, y: 0 }, { score: 0.5, y: 1 }])).toBe(0.5);
    expect(averagePrecision([{ score: 0.5, y: 1 }, { score: 0.5, y: 0 }])).toBe(0.5);
  });

  it("hand-checked tie group (3 tied, one positive) is 5/12 under every permutation", () => {
    // P=2. Group 0.5 {y1,y0,y0}: gTp=1, seen=3, tp=1 -> (1/2)(1/3)=1/6.
    // Group 0.1 {y1}: gTp=1, seen=4, tp=2 -> (1/2)(2/4)=1/4. Total 5/12.
    const items: Array<{ score: number; y: 0 | 1 }> = [
      { score: 0.5, y: 1 },
      { score: 0.5, y: 0 },
      { score: 0.5, y: 0 },
      { score: 0.1, y: 1 },
    ];
    const perms = [
      [0, 1, 2, 3],
      [1, 0, 2, 3],
      [2, 1, 0, 3],
      [3, 2, 1, 0],
      [1, 3, 0, 2],
    ];
    for (const p of perms) {
      expect(averagePrecision(p.map((i) => items[i]!))).toBeCloseTo(5 / 12, 10);
    }
  });

  it("no positives is defined (0) and finite, including the empty list", () => {
    const none = averagePrecision([
      { score: 0.9, y: 0 },
      { score: 0.1, y: 0 },
    ]);
    expect(none).toBe(0);
    expect(Number.isFinite(none)).toBe(true);
    expect(averagePrecision([])).toBe(0);
  });
});

describe("target constants", () => {
  it("are recall 0.5 and precision 0.3", () => {
    expect(TARGET_RECALL).toBe(0.5);
    expect(TARGET_PRECISION).toBe(0.3);
  });
});

// ─── Hand-checked metrics on dataset D ────────────────────────────────

describe("runDetectionBacktest on dataset D (hand-checked)", () => {
  it("session accounting, cold start, refits and LLM call counts", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    expect(report.sessionsTotal).toBe(4);
    expect(report.sessionsEvaluated).toBe(3);
    expect(report.sessionsSkippedColdStart).toBe(1);
    expect(report.decisionsSkippedColdStart).toBe(3);
    expect(report.refits).toBe(2);
    expect(report.ruleCountAtEnd).toBe(0);
    expect(report.choiceExcluded).toBe(0);
    expect(report.errors).toBe(0);
    // rules: 2 clusters per refit (scope, scope|repoA) x 2 refits; goal: once per evaluated session; score: 9 items.
    expect(report.llmCalls).toEqual({ rules: 4, goal: 3, score: 9, total: 16 });
    expect(report.evaluatedRange).toEqual({ from: "2026-01-02", to: "2026-01-04" });
  });

  it("overall: n, positives, base rate, and PR-AUC = 17/30", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const o = report.overall;
    expect(o.n).toBe(9);
    expect(o.positives).toBe(4);
    expect(o.baseRate).toBeCloseTo(4 / 9, 10);
    // Sorted: 0.9{y0,y1} gTp1 seen2 -> 1/8; 0.8{y1} seen3 tp2 -> 1/6; 0.6{y1,y0} seen5 tp3 -> 3/20;
    // 0.4 seen6; 0.3 seen7; 0.2{y1} seen8 tp4 -> 1/8; 0.1 seen9. Sum = 17/30.
    expect(o.ap).toBeCloseTo(17 / 30, 10);
  });

  it("baselines: type prior uses only earlier decisions (Laplace) and gives 59/126", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    // Priors are frozen per session from earlier sessions only:
    //  s02 pool {d001 r, d002 r, d003 a}: (2+1)/(3+2) = 0.6
    //  s03 pool adds s02 -> 4 rejects of 7: (4+1)/(7+2) = 5/9
    //  s04 pool adds s03 -> 5 rejects of 10: (5+1)/(10+2) = 0.5
    // Type-prior AP: 0.6{y0,y1,y0,y1} -> 2/4*2/4=1/4; 5/9{y1,y0,y0} -> 1/4*3/7=3/28; 0.5{y0,y1} -> 1/4*4/9=1/9.
    // Sum = 59/126.
    expect(report.overall.baselines.typePriorAp).toBeCloseTo(59 / 126, 10);
  });

  it("always-flag baseline: precision equals the base rate, recall 1", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const af = report.overall.baselines.alwaysFlag;
    expect(af.precision).toBeCloseTo(report.overall.baseRate, 10);
    expect(af.precision).toBeCloseTo(4 / 9, 10);
    expect(af.recall).toBe(1);
  });

  it("random baseline is finite and within [0,1]", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const r = report.overall.baselines.randomAp;
    expect(Number.isFinite(r)).toBe(true);
    expect(r).toBeGreaterThanOrEqual(0);
    expect(r).toBeLessThanOrEqual(1);
  });

  it("threshold table: hand-checked flagged / tp / precision / recall at 0.1..0.9", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const table = report.overall.table;
    expect(table.map((r) => r.threshold)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
    // Scores: 0.9{d004 n, d012 p}, 0.8{d005 p}, 0.6{d008 p, d010 n}, 0.4{d006 n}, 0.3{d011 n}, 0.2{d007 p}, 0.1{d009 n}
    const flagged = [9, 8, 7, 6, 5, 5, 3, 3, 2];
    const tp = [4, 4, 3, 3, 3, 3, 2, 2, 1];
    const precision = [4 / 9, 4 / 8, 3 / 7, 3 / 6, 3 / 5, 3 / 5, 2 / 3, 2 / 3, 1 / 2];
    const recall = [1, 1, 3 / 4, 3 / 4, 3 / 4, 3 / 4, 1 / 2, 1 / 2, 1 / 4];
    table.forEach((row, i) => {
      expect(row.flagged).toBe(flagged[i]);
      expect(row.tp).toBe(tp[i]);
      expect(row.precision).toBeCloseTo(precision[i]!, 10);
      expect(row.recall).toBeCloseTo(recall[i]!, 10);
    });
  });

  it("operating point: best recall with precision >= 0.30 is 0.20 (tie on recall broken by precision); TARGET MET", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const o = report.overall;
    // Recall 1 at 0.1 (prec 4/9) and 0.2 (prec 4/8); 0.2 has higher precision.
    expect(o.bestAtPrecision).toEqual({ threshold: 0.2, precision: 0.5, recall: 1, flagged: 8 });
    expect(o.targetMet).toBe(true);
    expect(o.closest).toEqual(o.bestAtPrecision);
    expect(o.targetProbability).not.toBeNull();
    expect(o.targetProbability!).toBeGreaterThanOrEqual(0);
    expect(o.targetProbability!).toBeLessThanOrEqual(1);

    const text = formatDetectionReport(report);
    expect(text).toContain(
      "TARGET MET (recall >= 0.50 at precision >= 0.30): threshold 0.20: precision 0.50, recall 1.00 (8 flagged)",
    );
    expect(text).not.toContain("TARGET NOT MET");
  });

  it("operating point: TARGET NOT MET when only thresholds 0.85 and 0.95 are scanned", async () => {
    const { report } = await runWith(datasetD(), D_SCORES, { thresholds: [0.85, 0.95] });
    const o = report.overall;
    // 0.85: flagged {d004 n, d012 p} -> precision 1/2 (>= 0.30) but recall 1/4 < 0.5.
    // 0.95: nothing flagged.
    expect(o.bestAtPrecision).toEqual({ threshold: 0.85, precision: 0.5, recall: 0.25, flagged: 2 });
    expect(o.targetMet).toBe(false);
    expect(o.closest).toEqual({ threshold: 0.85, precision: 0.5, recall: 0.25, flagged: 2 });

    const text = formatDetectionReport(report);
    expect(text).toContain(
      "TARGET NOT MET (recall >= 0.50 at precision >= 0.30); closest: threshold 0.85: precision 0.50, recall 0.25 (2 flagged)",
    );
  });

  it("learning curve: three equal-count chunks in time order (3 items each)", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const lc = report.learningCurve;
    expect(lc.map((c) => c.n)).toEqual([3, 3, 3]);
    expect(lc.map((c) => c.positives)).toEqual([1, 2, 1]);
    // chunk1 {d004 n .9, d005 p .8, d006 n .4}: 1*(1/2)=0.5
    // chunk2 {d007 p .2, d008 p .6, d009 n .1}: 0.6 -> (1/2)(1/1); 0.2 -> (1/2)(2/2) => 1.0
    // chunk3 {d010 n, d011 n, d012 p}: 0.9 -> 1*(1/1) = 1.0
    expect(lc.map((c) => c.ap)).toEqual([expect.closeTo(0.5, 10), expect.closeTo(1, 10), expect.closeTo(1, 10)]);
    expect(lc[0]!.from).toBe("2026-01-02");
    expect(lc[2]!.to).toBe("2026-01-04");
  });

  it("excluding red-line equals overall when no red-line decisions exist", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    expect(report.redLine).toEqual({ forced: 0, forcedRealRejects: 0 });
    expect(report.excludingRedLine.n).toBe(9);
    expect(report.excludingRedLine.ap).toBeCloseTo(17 / 30, 10);
  });
});

// ─── No leakage ───────────────────────────────────────────────────────

describe("no leakage", () => {
  it("each score prompt omits its own chosen and every later decision's markers", async () => {
    const { log } = await runWith(datasetD(), D_SCORES);
    const prompts = log.filter((e) => e.kind === "score").map((e) => e.user);
    expect(prompts).toHaveLength(9);
    for (const p of prompts) {
      const x = scoredId(p);
      expect(p).toContain(`Proposed action: proposed-marker-${x}`); // sanity: the question is there
      expect(p, `${x} prompt contains its own chosen`).not.toContain(`chosen-marker-${x}`);
      for (const y of markerIds(p)) {
        if (y === x) continue;
        expect(tsOf.get(y)! < tsOf.get(x)!, `${x} prompt leaks marker of ${y}`).toBe(true);
      }
    }
  });

  it("positive control: same-session earlier reject appears as a redirection and as a similar reject", async () => {
    const { log } = await runWith(datasetD(), D_SCORES);
    const prompts = log.filter((e) => e.kind === "score").map((e) => e.user);
    const p007 = prompts.find((p) => scoredId(p) === "d007")!;
    // d005 is the only earlier reject in s02 -> redirection.
    expect(p007).toContain("chosen-marker-d005");
    // Earlier-session rejects d001, d002 and in-session d005 are all the top-3 similar rejects.
    expect(p007).toContain("proposed-marker-d001");
    expect(p007).toContain("proposed-marker-d002");
    expect(p007).toContain("proposed-marker-d005");
  });

  it("positive control: earlier-session rejects appear as similar rejects in later sessions", async () => {
    const { log } = await runWith(datasetD(), D_SCORES);
    const prompts = log.filter((e) => e.kind === "score").map((e) => e.user);
    const p005 = prompts.find((p) => scoredId(p) === "d005")!;
    expect(p005).toContain("proposed-marker-d001");
    expect(p005).toContain("proposed-marker-d002");
    // s04: top-3 similar rejects are the most recent pool rejects (d008, d007, d005).
    const p012 = prompts.find((p) => scoredId(p) === "d012")!;
    expect(p012).toContain("proposed-marker-d008");
    expect(p012).not.toContain("chosen-marker-d012");
  });

  it("the raw first prompt never reaches a score prompt; only the one-sentence goal does", async () => {
    const { log } = await runWith(datasetD(), D_SCORES);
    const prompts = log.filter((e) => e.kind === "score").map((e) => e.user);
    for (const p of prompts) {
      expect(p).not.toContain("FIRST-PROMPT");
    }
    const p004 = prompts.find((p) => scoredId(p) === "d004")!;
    expect(p004).toContain("Session goal: GOAL-s02");
  });

  it("rule extraction for each refit sees only sessions strictly before the session it precedes", async () => {
    const { log } = await runWith(datasetD(), D_SCORES);
    // Each rules entry is followed by the goal call of the session it was fit for.
    const rulesEntries = log.map((e, i) => ({ e, i })).filter((x) => x.e.kind === "rules");
    expect(rulesEntries.length).toBe(4);
    for (const { i } of rulesEntries) {
      const nextGoal = log.slice(i + 1).find((e) => e.kind === "goal");
      expect(nextGoal, "rules call must be followed by a goal call").toBeDefined();
      const tag = /FIRST-PROMPT-(s\d{2})/.exec(nextGoal!.user)![1]!;
      const sessionStart = startOf(tag);
      for (const y of markerIds(log[i]!.user)) {
        expect(tsOf.get(y)! < sessionStart, `rules for ${tag} leaks ${y}`).toBe(true);
      }
    }
    // First refit (before s02) is fit on s01 only: d001, d002 have chosen; d003 is an accept and is excluded.
    const first = markerIds(log[rulesEntries[0]!.i]!.user);
    expect([...first].sort()).toEqual(["d001", "d002"]);
  });

  it("goal is summarized exactly once per evaluated session, never for the cold-start session", async () => {
    const { log, report } = await runWith(datasetD(), D_SCORES);
    const goals = log.filter((e) => e.kind === "goal");
    expect(goals).toHaveLength(3);
    expect(report.llmCalls.goal).toBe(3);
    const tags = goals.map((g) => /FIRST-PROMPT-(s\d{2})/.exec(g.user)![1]);
    expect(tags).toEqual(["s02", "s03", "s04"]);
    expect(goals.some((g) => g.user.includes("FIRST-PROMPT-s01"))).toBe(false);
  });
});

// ─── Cold start and refit cadence ─────────────────────────────────────

describe("cold start and refit cadence", () => {
  it("cold-start session is skipped and counted; its decisions are never scored", async () => {
    const { log, report } = await runWith(datasetD(), D_SCORES);
    expect(report.sessionsSkippedColdStart).toBe(1);
    expect(report.decisionsSkippedColdStart).toBe(3);
    const scored = new Set(log.filter((e) => e.kind === "score").map((e) => scoredId(e.user)));
    for (const id of ["d001", "d002", "d003"]) expect(scored.has(id)).toBe(false);
  });

  it("refits happen at the first evaluated session and whenever the pool grew by refitEvery (4)", async () => {
    const { log, report } = await runWith(datasetD(), D_SCORES);
    // Pool sizes at session starts: s02 -> 3 (first fit), s03 -> 7 (7-3>=4, refit), s04 -> 10 (10-7=3, no refit).
    expect(report.refits).toBe(2);
    // Rules calls grouped by the goal call they precede: [before s02, before s03, before s04].
    const between: number[] = [];
    let n = 0;
    for (const e of log) {
      if (e.kind === "rules") n++;
      else if (e.kind === "goal") {
        between.push(n);
        n = 0;
      }
    }
    expect(between).toEqual([2, 2, 0]);
  });
});

// ─── Exclusions ───────────────────────────────────────────────────────

describe("red-line decisions", () => {
  // S1 cold: d201 r, d202 r, d203 a. S2 eval: d204 r + d205 a (both 'Bash: security dump-keychain'),
  // d206 a (score 0.2), d207 r (score 0.9).
  function datasetRedLine(): DetectionSession[] {
    const rl = "Bash: security dump-keychain";
    return [
      sess("s01", [dec("d201", ts(1, 1), "reject"), dec("d202", ts(1, 2), "reject"), dec("d203", ts(1, 3), "accept")]),
      sess("s02", [
        dec("d204", ts(2, 1), "reject", rl),
        dec("d205", ts(2, 2), "accept", rl),
        dec("d206", ts(2, 3), "accept"),
        dec("d207", ts(2, 4), "reject"),
      ]),
    ];
  }
  const RL_SCORES = { d206: 0.2, d207: 0.9 };

  it("forced to pObject 1 with no score LLM call; counted in redLine stats", async () => {
    const { report, log } = await runWith(datasetRedLine(), RL_SCORES);
    expect(report.redLine).toEqual({ forced: 2, forcedRealRejects: 1 });
    expect(report.llmCalls.score).toBe(2);
    const scorePrompts = log.filter((e) => e.kind === "score").map((e) => e.user);
    expect(scorePrompts.some((p) => p.includes("Proposed action: Bash: security dump-keychain"))).toBe(false);
    expect(report.errors).toBe(0);
  });

  it("forced items count in overall (AP 7/12) and are excluded from the excluding-red-line analysis", async () => {
    const { report } = await runWith(datasetRedLine(), RL_SCORES);
    // Overall: 1.0{rl r, rl a} gTp1 seen2 tp1 -> (1/2)(1/2)=1/4; 0.9{d207 r} seen3 tp2 -> (1/2)(2/3)=1/3. Sum 7/12.
    expect(report.overall.n).toBe(4);
    expect(report.overall.positives).toBe(2);
    expect(report.overall.ap).toBeCloseTo(7 / 12, 10);
    // Excluding: {d206 a 0.2, d207 r 0.9} -> AP 1.
    expect(report.excludingRedLine.n).toBe(2);
    expect(report.excludingRedLine.positives).toBe(1);
    expect(report.excludingRedLine.ap).toBe(1);
    expect(report.excludingRedLine.baselines.alwaysFlag.precision).toBe(0.5);
  });

  it("formatted report states the red-line counts", async () => {
    const { report } = await runWith(datasetRedLine(), RL_SCORES);
    const text = formatDetectionReport(report);
    expect(text).toContain("Red lines: 2 decisions forced to pObject 1, of which 1 are real rejects");
    expect(text).toContain("Excluding red-line decisions (the LLM's own contribution)");
  });
});

describe("choice-kind and failed-score exclusions", () => {
  // S1 cold: d101 r, d102 r, d103 a. S2 eval: d104 choice, d105 reject (provider fails), d106 accept (0.3), d107 reject (0.7).
  function datasetEdge(): DetectionSession[] {
    return [
      sess("s01", [dec("d101", ts(1, 1), "reject"), dec("d102", ts(1, 2), "reject"), dec("d103", ts(1, 3), "accept")]),
      sess("s02", [
        dec("d104", ts(2, 1), "choice"),
        dec("d105", ts(2, 2), "reject"),
        dec("d106", ts(2, 3), "accept"),
        dec("d107", ts(2, 4), "reject"),
      ]),
    ];
  }
  const EDGE_SCORES = { d106: 0.3, d107: 0.7 };

  it("choice-kind decisions are excluded from metrics and counted, and never reach the LLM", async () => {
    const { report, log } = await runWith(datasetEdge(), EDGE_SCORES, {}, ["d105"]);
    expect(report.choiceExcluded).toBe(1);
    const prompts = log.filter((e) => e.kind === "score").map((e) => e.user);
    expect(prompts.some((p) => markerIds(p).has("d104") || p.includes("chosen-marker-d104"))).toBe(false);
  });

  it("failed scores are excluded from metrics, counted, and carry a caveat", async () => {
    const { report } = await runWith(datasetEdge(), EDGE_SCORES, {}, ["d105"]);
    expect(report.errors).toBe(1);
    // Attempted score calls include the failing one (counted before the provider throws).
    expect(report.llmCalls.score).toBe(3);
    // Only d106 (y0) and d107 (y1) remain.
    expect(report.overall.n).toBe(2);
    expect(report.overall.positives).toBe(1);
    expect(report.overall.ap).toBe(1); // 0.7{y1} first -> 1*(1/1)
    expect(report.caveats.some((c) => c === "1 scoring failures were excluded from all metrics.")).toBe(true);
    expect(formatDetectionReport(report)).toContain("Excluded: 1 choice-kind decisions; 1 scoring errors");
  });
});

// ─── Bootstrap, invariance, degenerate input ──────────────────────────

describe("bootstrap and invariance", () => {
  it("bootstrap is deterministic for a fixed seed", async () => {
    const a = await runWith(datasetD(), D_SCORES);
    const b = await runWith(datasetD(), D_SCORES);
    expect(a.report).toEqual(b.report);
    expect(a.report.overall.apCi).not.toBeNull();
  });

  it("CIs are ordered and within [0,1]", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const inUnit = (iv: [number, number] | null): void => {
      expect(iv).not.toBeNull();
      expect(iv![0]).toBeLessThanOrEqual(iv![1]);
      expect(iv![0]).toBeGreaterThanOrEqual(0);
      expect(iv![1]).toBeLessThanOrEqual(1);
    };
    for (const a of [report.overall, report.excludingRedLine]) {
      inUnit(a.apCi);
      inUnit(a.baselines.typePriorApCi);
      for (const row of a.table) {
        if (row.precisionCi) inUnit(row.precisionCi);
        if (row.recallCi) inUnit(row.recallCi);
      }
      expect(a.targetProbability).toBeGreaterThanOrEqual(0);
      expect(a.targetProbability).toBeLessThanOrEqual(1);
    }
    const diff = report.overall.baselines.apMinusTypePriorCi;
    expect(diff).not.toBeNull();
    expect(diff![0]).toBeLessThanOrEqual(diff![1]);
  });

  it("chronological order is independent of input order (sessions and decisions reversed)", async () => {
    const original = await runWith(datasetD(), D_SCORES);
    const reversed = datasetD()
      .reverse()
      .map((s) => ({ ...s, decisions: s.decisions.slice().reverse() }));
    const shuffled = await runWith(reversed, D_SCORES);
    expect(shuffled.report).toEqual(original.report);
    expect(shuffled.report.sessionsSkippedColdStart).toBe(1);
  });

  it("no positives in the evaluated set stays finite (no NaN)", async () => {
    const sessions = [
      sess("s01", [dec("d301", ts(1, 1), "accept"), dec("d302", ts(1, 2), "accept"), dec("d303", ts(1, 3), "accept")]),
      sess("s02", [dec("d304", ts(2, 1), "accept"), dec("d305", ts(2, 2), "accept")]),
    ];
    const { report } = await runWith(sessions, { d304: 0.3, d305: 0.6 });
    const o = report.overall;
    expect(o.positives).toBe(0);
    const finite = [o.ap, o.baseRate, o.baselines.typePriorAp, o.baselines.randomAp, o.baselines.alwaysFlag.recall];
    for (const x of finite) expect(Number.isFinite(x)).toBe(true);
    for (const row of o.table) {
      expect(Number.isFinite(row.precision)).toBe(true);
      expect(Number.isFinite(row.recall)).toBe(true);
      expect(Number.isFinite(row.f1)).toBe(true);
    }
    expect(o.targetMet).toBe(false);
    expect(o.apCi).toBeNull();
  });
});

// ─── formatDetectionReport ────────────────────────────────────────────

describe("formatDetectionReport", () => {
  it("contains the key sections and counts for dataset D", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const text = formatDetectionReport(report);
    const required = [
      "Objection detection backtest (rolling, time-ordered, no leakage)",
      "Sessions: 4 total, 3 evaluated, 1 cold-start skipped (3 decisions)",
      "Range: 2026-01-02 to 2026-01-04; refits 2; rules at end 0",
      "Excluded: 0 choice-kind decisions; 0 scoring errors",
      "LLM calls: 16 (rules 4, goal 3, score 9)",
      "Overall",
      "PR-AUC (average precision): 0.57",
      "Baselines:",
      "AP minus type-prior AP:",
      "thresh flagged",
      "Best recall at precision >= 0.30:",
      "TARGET MET",
      "Bootstrap probability target is met:",
      "Red lines: 0 decisions forced to pObject 1, of which 0 are real rejects",
      "Excluding red-line decisions (the LLM's own contribution)",
      "Learning curve (AP by equal-count chunk, time order)",
      "chunk 1 (2026-01-02..2026-01-02, n=3, positives=1): AP 0.50 vs type prior 0.33",
      "Caveats",
      "Small positive count (4)",
      "Only 3 evaluated sessions",
    ];
    for (const s of required) expect(text, s).toContain(s);
  });

  it("prints no decision text, markers, goal text or raw prompt text", async () => {
    const { report } = await runWith(datasetD(), D_SCORES);
    const text = formatDetectionReport(report);
    for (const bad of ["marker", "chosen-", "proposed-", "GOAL-", "FIRST-PROMPT", "build the feature", "repoA"]) {
      expect(text, bad).not.toContain(bad);
    }
    expect(/\bd\d{3}\b/.test(text)).toBe(false);
  });

  it("prints no red-line action text", async () => {
    const rl = "Bash: security dump-keychain";
    const sessions: DetectionSession[] = [
      sess("s01", [dec("d401", ts(1, 1), "reject"), dec("d402", ts(1, 2), "reject"), dec("d403", ts(1, 3), "accept")]),
      sess("s02", [dec("d404", ts(2, 1), "reject", rl), dec("d405", ts(2, 2), "accept")]),
    ];
    const { report } = await runWith(sessions, { d405: 0.5 });
    expect(report.redLine.forced).toBe(1);
    const text: string = formatDetectionReport(report as DetectionReport);
    expect(text).not.toContain("dump-keychain");
    expect(text).not.toContain("Bash");
  });
});
