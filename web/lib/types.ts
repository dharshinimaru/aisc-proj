/**
 * Types for the Nod app. Contract types come from src/shared/decision.ts (type-only imports, never
 * edited here). The /v1/me/* response shapes are NOT in the contract yet, so they are defined below as
 * a PROPOSAL for Track B. Anything marked PROPOSED needs sign-off before Track B ships it.
 */
import type {
  AgentId,
  DecisionId,
  DialLevel,
  Domain,
  Grant,
  GrantRequest,
  OutcomeKind,
  ProfileExport,
  ReportOutcomeRequest,
  ReportOutcomeResponse,
} from "@shared/decision";

export type { AgentId, DecisionId, DialLevel, Domain, Grant, GrantRequest, OutcomeKind, ProfileExport, ReportOutcomeRequest, ReportOutcomeResponse };

/** PROPOSED: GET /v1/me/asks?since=ISO → AskItem[] (decisions with action "ask", newest first, non-shadow, no outcome yet). */
export interface AskItem {
  decision_id: DecisionId;
  agent: AgentId;
  domain: Domain;
  ts: string;
  /** What the agent wants to do, one line. Derived server-side from the decision; never raw state. */
  summary: string;
  /** DecideResponse.why */
  why: string;
}

/** PROPOSED: GET/PUT /v1/me/dials. PUT replaces the whole map and returns it. */
export type Dials = Record<Domain, DialLevel>;

/** PROPOSED: GET /v1/me/trust */
export interface TrustSummary {
  acted_today: number;
  asked_today: number;
  /** Ask counts for the last 4 ISO weeks, oldest → newest. The last entry is the current week. */
  weeks: { week_start: string; asks: number }[];
}

export const DIAL_LEVELS: DialLevel[] = ["off", "low", "medium", "high"];
