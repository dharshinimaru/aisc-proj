import "server-only";
import { ApiError } from "./errors";
import { mock } from "./mock";
import type { AskItem, Dials, Grant, GrantRequest, ProfileExport, ReportOutcomeRequest, ReportOutcomeResponse, TrustSummary } from "./types";

/**
 * The ONLY module that talks to the Decision API. Server-side only, so the user key never reaches the
 * browser. With NOD_API_URL unset it serves the in-memory mock (lib/mock.ts) using the same shapes.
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
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

const live = () => apiMode() === "live";

export const api = {
  getAsks: (sinceIso: string): Promise<AskItem[]> =>
    live() ? call("GET", `/v1/me/asks?since=${encodeURIComponent(sinceIso)}`) : mock.asks(sinceIso),

  reportOutcome: (req: ReportOutcomeRequest): Promise<ReportOutcomeResponse> =>
    live() ? call("POST", "/v1/report_outcome", req) : mock.report(req.decision_id, req.outcome, req.final, req.note),

  getDials: (): Promise<Dials> => (live() ? call("GET", "/v1/me/dials") : mock.dials()),
  putDials: (dials: Dials): Promise<Dials> => (live() ? call("PUT", "/v1/me/dials", dials) : mock.setDials(dials)),

  getTrust: (): Promise<TrustSummary> => (live() ? call("GET", "/v1/me/trust") : mock.trust()),

  getGrants: (): Promise<Grant[]> => (live() ? call("GET", "/v1/me/grants") : mock.grants()),
  postGrant: (req: GrantRequest): Promise<Grant> => (live() ? call("POST", "/v1/me/grants", req) : mock.grant(req)),

  exportProfile: (): Promise<ProfileExport> => (live() ? call("GET", "/v1/me/export") : mock.export()),
  deleteMe: (): Promise<void> => (live() ? call("DELETE", "/v1/me") : mock.deleteMe()),
};
