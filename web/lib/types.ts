/** Nod uses the shared contract directly (src/shared/decision.ts). Nothing is redefined here. */
import type {
  DialLevel,
  MeAsk,
  MeAsksResponse,
  MeDialsResponse,
  MeDialsUpdate,
  MeGrantsResponse,
  MeTrustResponse,
  Grant,
  GrantRequest,
  ProfileExport,
  ReportOutcomeRequest,
  ReportOutcomeResponse,
} from "@shared/decision";

export type {
  DialLevel, MeAsk, MeAsksResponse, MeDialsResponse, MeDialsUpdate, MeGrantsResponse, MeTrustResponse,
  Grant, GrantRequest, ProfileExport, ReportOutcomeRequest, ReportOutcomeResponse,
};
export type MeGrant = MeGrantsResponse["grants"][number];

export const DIAL_LEVELS: DialLevel[] = ["off", "low", "medium", "high"];
