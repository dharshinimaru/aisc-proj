/**
 * Scoring of one test decision against a detailed prediction. Reusable by any backtest driver.
 * Holds booleans only; no decision text.
 */
import type { Decision } from "../shared/schema.js";
import type { DetailedPrediction } from "./predictor.js";
import { norm } from "./predictor.js";
import type { Judge } from "./judge.js";
import { actualOutcome } from "./verdict.js";

export type Scored =
  | {
      kind: "verdict";
      actual: "accept" | "reject";
      predicted: "accept" | "reject";
      verdictCorrect: boolean;
      /** Only for actual rejects that have an `instead`. */
      intent?: "same" | "different" | "error";
      /** Whether a predicted-reject had an `instead` to judge (false -> counted as different). */
      predictedInstead?: boolean;
    }
  | { kind: "choice"; correct: boolean };

export async function scoreDecision(
  actual: Pick<Decision, "signal" | "options" | "chosen">,
  p: DetailedPrediction,
  judge: Judge,
): Promise<Scored> {
  const a = actualOutcome(actual);
  if (a.kind === "choice") return { kind: "choice", correct: norm(p.choice) === norm(a.chosen) };
  const out: Scored = {
    kind: "verdict",
    actual: a.verdict,
    predicted: p.verdict,
    verdictCorrect: p.verdict === a.verdict,
  };
  if (a.verdict === "reject" && a.instead) {
    out.predictedInstead = !!p.instead;
    // Predicted accept or no stated alternative: nothing to compare, so a miss without a judge call.
    out.intent = p.verdict === "reject" && p.instead ? await judge(p.instead, a.instead) : "different";
  }
  return out;
}
