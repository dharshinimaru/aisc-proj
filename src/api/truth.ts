import type { Answer, DecisionRecord, OutcomeRecord } from "../shared/decision.js";

/**
 * Ground truth per question for Calibrator.observe.
 *  - explicit `finals[q]` always wins; a lone `final` applies only to single-question decisions
 *  - noul: accepted/edited → true, rejected/undone/returned/disputed → false
 *  - choice/score without a final: accepted confirms the predicted value; any other outcome gives no label
 */
export function deriveTruths(d: DecisionRecord, o: OutcomeRecord): Record<string, string | number | boolean> {
  const names = Object.keys(d.questions);
  const truths: Record<string, string | number | boolean> = {};
  for (const name of names) {
    const q = d.questions[name]!;
    const a = d.answers[name] as Answer | undefined;
    const explicit = o.finals?.[name] ?? (names.length === 1 ? o.final : undefined);
    if (explicit !== undefined) {
      if (q.type === "noul" && typeof explicit !== "boolean") continue;
      truths[name] = explicit;
    } else if (q.type === "noul") {
      truths[name] = o.outcome === "accepted" || o.outcome === "edited";
    } else if (o.outcome === "accepted" && a && "confidence" in a) {
      truths[name] = a.value;
    }
  }
  return truths;
}
