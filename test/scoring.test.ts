import { describe, it, expect, vi } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import type { DetailedPrediction } from "../src/engine/predictor.js";
import type { Judge, JudgeVerdict } from "../src/engine/judge.js";
import { scoreDecision } from "../src/engine/scoring.js";

type Actual = Pick<Decision, "signal" | "options" | "chosen">;

const pred = (p: Partial<DetailedPrediction> = {}): DetailedPrediction => ({
  choice: "x",
  rawConfidence: 0.5,
  ruleIds: [],
  verdict: "accept",
  ...p,
});

const actual = (p: Partial<Actual> = {}): Actual => ({ signal: "correction", options: [], chosen: "keep it simple", ...p });

/** Judge spy that always answers `v`. */
const judgeReturning = (v: JudgeVerdict) => vi.fn<Judge>(async (_predicted: string, _actual: string) => v);

describe("scoreDecision: verdict branch, hit and miss", () => {
  it("accept actual, accept predicted: correct, no intent fields, judge not called", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(actual({ signal: "accept", chosen: "accept" }), pred({ verdict: "accept" }), judge);
    expect(s).toStrictEqual({ kind: "verdict", actual: "accept", predicted: "accept", verdictCorrect: true });
    expect(judge).not.toHaveBeenCalled();
  });

  it("accept actual, reject predicted: a miss, judge not called", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(
      actual({ signal: "accept", chosen: "accept" }),
      pred({ verdict: "reject", instead: "ask first" }),
      judge,
    );
    expect(s).toMatchObject({ kind: "verdict", actual: "accept", predicted: "reject", verdictCorrect: false });
    expect(judge).not.toHaveBeenCalled();
  });

  it("reject actual with no instead, reject predicted: correct, no intent fields", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(actual({ signal: "revert", chosen: "reject" }), pred({ verdict: "reject" }), judge);
    expect(s).toStrictEqual({ kind: "verdict", actual: "reject", predicted: "reject", verdictCorrect: true });
    expect(judge).not.toHaveBeenCalled();
  });

  it("reject actual with no instead, accept predicted: a miss", async () => {
    const s = await scoreDecision(actual({ signal: "answer", options: [], chosen: "interrupted" }), pred({ verdict: "accept" }), judgeReturning("same"));
    expect(s).toMatchObject({ actual: "reject", predicted: "accept", verdictCorrect: false });
    expect("intent" in s).toBe(false);
  });

  it("reject actual, accept predicted: a miss", async () => {
    const s = await scoreDecision(actual(), pred({ verdict: "accept" }), judgeReturning("same"));
    expect(s).toMatchObject({ actual: "reject", predicted: "accept", verdictCorrect: false });
  });
});

describe("scoreDecision: verdict branch, inputs for reject recall and precision", () => {
  it("reports actual and predicted verdicts so the backtest can compute recall and precision", async () => {
    const r1 = await scoreDecision(actual(), pred({ verdict: "reject" }), judgeReturning("same"));
    const r2 = await scoreDecision(actual(), pred({ verdict: "accept" }), judgeReturning("same"));
    expect(r1).toMatchObject({ actual: "reject", predicted: "reject" });
    expect(r2).toMatchObject({ actual: "reject", predicted: "accept" });
  });
});

describe("scoreDecision: intent is judged only when predicted reject has an instead", () => {
  it("judges predicted instead against actual instead, in that order, and returns the judge verdict", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(
      actual({ chosen: "keep it simple" }),
      pred({ verdict: "reject", instead: "simplify it" }),
      judge,
    );
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledWith("simplify it", "keep it simple");
    expect(s).toStrictEqual({
      kind: "verdict",
      actual: "reject",
      predicted: "reject",
      verdictCorrect: true,
      intent: "same",
      predictedInstead: true,
    });
  });

  it.each(["same", "different", "error"] as const)("passes the judge's %s through", async (v) => {
    const s = await scoreDecision(actual(), pred({ verdict: "reject", instead: "x" }), judgeReturning(v));
    expect(s).toMatchObject({ intent: v, predictedInstead: true });
  });

  it("predicted reject without an instead: intent is 'different' without calling the judge", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(actual(), pred({ verdict: "reject" }), judge);
    expect(judge).not.toHaveBeenCalled();
    expect(s).toMatchObject({ intent: "different", predictedInstead: false, verdictCorrect: true });
  });

  it("predicted accept (even with the rest of the reject) counts as 'different' and the judge is not called", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(actual(), pred({ verdict: "accept" }), judge);
    expect(judge).not.toHaveBeenCalled();
    expect(s).toMatchObject({ intent: "different", predictedInstead: false, verdictCorrect: false });
  });

  it("actual reject with no instead: no intent at all, even if the prediction had one", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(actual({ signal: "answer", options: [], chosen: "reject" }), pred({ verdict: "reject", instead: "x" }), judge);
    expect(judge).not.toHaveBeenCalled();
    expect("intent" in s).toBe(false);
    expect("predictedInstead" in s).toBe(false);
  });

  it("actual accept never gets an intent", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(actual({ signal: "accept", chosen: "accept" }), pred({ verdict: "reject", instead: "x" }), judge);
    expect(judge).not.toHaveBeenCalled();
    expect("intent" in s).toBe(false);
  });
});

describe("scoreDecision: multiple-choice branch", () => {
  const choiceActual = (chosen: string | undefined): Actual => ({ signal: "answer", options: ["redis", "postgres"], chosen });

  it("exact option label match is correct", async () => {
    const judge = judgeReturning("same");
    const s = await scoreDecision(choiceActual("postgres"), pred({ choice: "postgres" }), judge);
    expect(s).toStrictEqual({ kind: "choice", correct: true });
    expect(judge).not.toHaveBeenCalled();
  });

  it("a different option is wrong", async () => {
    const s = await scoreDecision(choiceActual("postgres"), pred({ choice: "redis" }), judgeReturning("same"));
    expect(s).toStrictEqual({ kind: "choice", correct: false });
  });

  it("with no chosen label, the answer is wrong", async () => {
    const s = await scoreDecision(choiceActual(undefined), pred({ choice: "redis" }), judgeReturning("same"));
    expect(s).toStrictEqual({ kind: "choice", correct: false });
  });

  // Known-failing candidate: scoring uses choicesMatch, which accepts one option label that contains
  // another (e.g. "in-memory" matches "in-memory cache"). The brief says multiple-choice scoring is exact.
  it("a predicted option that is only a substring of the chosen option is not counted correct", async () => {
    const s = await scoreDecision(
      { signal: "answer", options: ["in-memory", "in-memory cache"], chosen: "in-memory cache" },
      pred({ choice: "in-memory" }),
      judgeReturning("same"),
    );
    expect(s).toStrictEqual({ kind: "choice", correct: false });
  });
});
