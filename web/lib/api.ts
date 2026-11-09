import "server-only";
import { ApiError } from "./errors";
import { mock } from "./mock";
import type {
  DialLevel, GrantRequest, MeAsksResponse, MeDialsResponse, MeDialsUpdate, MeGrantsResponse, MeTrustResponse,
  ProfileExport, ReportOutcomeRequest, ReportOutcomeResponse,
} from "./types";

/**
 * The ONLY module that talks to the Decision API. Server-side only, so the user key never reaches the
 * browser. With NOD_API_URL unset it serves the in-memory mock (lib/mock.ts), which returns the same shared shapes.
 */
export function apiMode(): "live" | "mock" {
  return process.env.NOD_API_URL ? "live" : "mock";
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const base = process.env.NOD_API_URL!.replace(/\/+$/, "");
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.NOD_USER_KEY ?? ""}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new ApiError(res.status, `API ${method} ${path.split("?")[0]} failed (${res.status})`);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

const live = () => apiMode() === "live";

export const api = {
  getAsks: (sinceIso: string): Promise<MeAsksResponse> =>
    live() ? call("GET", `/v1/me/asks?since=${encodeURIComponent(sinceIso)}`) : mock.asks(sinceIso),

  reportOutcome: (req: ReportOutcomeRequest): Promise<ReportOutcomeResponse> =>
    // A swipe is the user's own label, so it goes to the user-scoped endpoint (/v1/report_outcome needs an agent key).
    live() ? call("POST", "/v1/me/outcomes", req) : mock.report(req.decision_id, req.outcome, req.note),

  getDials: (): Promise<MeDialsResponse> => (live() ? call("GET", "/v1/me/dials") : mock.dials()),
  putDial: (u: MeDialsUpdate): Promise<MeDialsResponse> =>
    live() ? call("PUT", "/v1/me/dials", u) : mock.putDial(u.domain, u.level as DialLevel),

  getTrust: (): Promise<MeTrustResponse> => (live() ? call("GET", "/v1/me/trust") : mock.trust()),

  getGrants: (): Promise<MeGrantsResponse> => (live() ? call("GET", "/v1/me/grants") : mock.grants()),
  /** Revoke-only on /v1/me (send revoke: true); returns the user's full grant list. */
  postGrant: (req: GrantRequest): Promise<MeGrantsResponse> =>
    live() ? call("POST", "/v1/me/grants", req) : mock.grant(req),

  exportProfile: (): Promise<ProfileExport> => (live() ? call("GET", "/v1/me/export") : mock.export()),
  deleteMe: (): Promise<void> => (live() ? call("DELETE", "/v1/me") : mock.deleteMe()),
};
