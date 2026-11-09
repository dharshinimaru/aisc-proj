import { NOD_CHIPS } from "@shared/decision";
import type { ReportOutcomeRequest } from "./types";

export type Swipe = "yes" | "no" | "not_like_that";
export const CHIPS = NOD_CHIPS;
export type Chip = (typeof NOD_CHIPS)[number];

/**
 * Every swipe is an explicit outcome label. "Not like that" is an edit; the chip travels in `note`
 * (per the contract), and for "other" the user's text follows it.
 */
export function buildOutcome(decision_id: string, swipe: Swipe, chip?: Chip, text?: string): ReportOutcomeRequest {
  if (swipe === "yes") return { decision_id, outcome: "accepted", signal: "explicit" };
  if (swipe === "no") return { decision_id, outcome: "rejected", signal: "explicit" };
  const extra = text?.trim().slice(0, 280);
  const note = chip ? (extra ? `${chip}: ${extra}` : chip) : extra || undefined;
  return { decision_id, outcome: "edited", signal: "explicit", ...(note ? { note } : {}) };
}
