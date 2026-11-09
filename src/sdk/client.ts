/**
 * Personify TypeScript client (Track C).
 *
 *   const p = new Personify({ apiKey, baseUrl });
 *   const d = await p.decideOrDefault(req, fallback); // never throws
 *
 * Every call has a timeout and at most one retry (network error, timeout, 429, 502/503/504).
 * Keys are sent only in the Authorization header and never appear in errors or logs.
 */
import type {
  DecideRequest,
  DecideResponse,
  Grant,
  MeGrantsResponse,
  ProfileExport,
  ReportOutcomeRequest,
  ReportOutcomeResponse,
  UserId,
} from "../shared/decision.js";
import { PersonifyError } from "./errors.js";

export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_RETRY_DELAY_MS = 150;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface PersonifyOptions {
  apiKey: string;
  baseUrl: string;
  /** Per-attempt timeout. Default 5000 ms. */
  timeoutMs?: number;
  /** Pause before the single retry. Default 150 ms. */
  retryDelayMs?: number;
  /** Injected for tests. Defaults to global fetch. */
  fetch?: FetchLike;
}

export interface CallOptions {
  timeoutMs?: number;
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);

export class Personify {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: PersonifyOptions) {
    if (!opts.apiKey) throw new PersonifyError("apiKey is required");
    if (!opts.baseUrl) throw new PersonifyError("baseUrl is required");
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  /** POST /v1/decide */
  decide(req: DecideRequest, opts?: CallOptions): Promise<DecideResponse> {
    return this.request<DecideResponse>("POST", "/v1/decide", req, opts);
  }

  /** POST /v1/report_outcome */
  reportOutcome(req: ReportOutcomeRequest, opts?: CallOptions): Promise<ReportOutcomeResponse> {
    return this.request<ReportOutcomeResponse>("POST", "/v1/report_outcome", req, opts);
  }

  /** GET /v1/profile/{user}/grants: grants for `user`, one per agent. Needs the user's key. */
  grants(user: UserId, opts?: CallOptions): Promise<Grant[]> {
    return this.request<Grant[]>("GET", `/v1/profile/${encodeURIComponent(user)}/grants`, undefined, opts);
  }

  /** GET /v1/me/grants: the key's own user's grants with agent names (what Nod shows). Needs a user key. */
  async meGrants(opts?: CallOptions): Promise<MeGrantsResponse["grants"]> {
    const body = await this.request<MeGrantsResponse>("GET", "/v1/me/grants", undefined, opts);
    if (!body || !Array.isArray(body.grants)) throw new PersonifyError("unexpected grants response");
    return body.grants;
  }

  /** GET /v1/profile/{user}/export: the user's own data, returned to them. */
  export(user: UserId, opts?: CallOptions): Promise<ProfileExport> {
    return this.request<ProfileExport>("GET", `/v1/profile/${encodeURIComponent(user)}/export`, undefined, opts);
  }

  /**
   * Fail-open decide: returns the response, or `fallback` on ANY error (timeout, network, 4xx/5xx,
   * malformed body). Never throws. Check `"decision_id" in result` to tell them apart.
   */
  async decideOrDefault<T>(req: DecideRequest, fallback: T, opts?: CallOptions): Promise<DecideResponse | T> {
    try {
      const res = await this.decide(req, opts);
      if (!res || typeof res !== "object" || typeof res.decision_id !== "string") return fallback;
      return res;
    } catch {
      return fallback;
    }
  }

  private async request<T>(method: "GET" | "POST", path: string, body: unknown, opts?: CallOptions): Promise<T> {
    let last: PersonifyError | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryDelayMs));
      try {
        return await this.attempt<T>(method, path, body, opts?.timeoutMs ?? this.timeoutMs);
      } catch (err) {
        last = err instanceof PersonifyError ? err : new PersonifyError("request failed", { retryable: true });
        if (!last.retryable) throw last;
      }
    }
    throw last ?? new PersonifyError("request failed");
  }

  private async attempt<T>(method: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}`, accept: "application/json" };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new PersonifyError(timedOut ? `timeout after ${timeoutMs}ms` : "network error", { retryable: true });
    }
    if (!res.ok) {
      // Drain without reading the body into the error: it may echo request data.
      void res.body?.cancel().catch(() => undefined);
      throw new PersonifyError(`HTTP ${res.status}`, { status: res.status, retryable: RETRY_STATUS.has(res.status) });
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new PersonifyError("malformed response", { status: res.status });
    }
  }
}
