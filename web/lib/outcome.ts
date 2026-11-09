import type { ReportOutcomeRequest } from "./types";

export type Swipe = "yes" | "no" | "not_like_that";

export const CHIPS = ["cheaper", "later", "nonstop", "other"] as const;
export type Chip = (typeof CHIPS)[number];

/** Every swipe is an explicit outcome label. "Not like that" is an edit: the chip says what to change. */
export function buildOutcome(decision_id: string, swipe: Swipe, chip?: Chip, note?: string): ReportOutcomeRequest {
  const trimmed = note?.trim().slice(0, 280) || undefined;
  if (swipe === "yes") return { decision_id, outcome: "accepted", signal: "explicit" };
  if (swipe === "no") return { decision_id, outcome: "rejected", signal: "explicit" };
  return { decision_id, outcome: "edited", signal: "explicit", ...(chip ? { final: chip } : {}), ...(trimmed ? { note: trimmed } : {}) };
}

export function agentName(agent: string): string {
  return agent.replace(/^agt_/, "").replace(/_/g, " ");
}
