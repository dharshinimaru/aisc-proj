import "server-only";
import type { AskItem, Dials, Grant, GrantRequest, ProfileExport, TrustSummary } from "./types";

/** In-memory stand-in for the Decision API until Track B lands /v1/me/*. State lives on globalThis. */
interface MockState {
  asks: AskItem[];
  answered: number;
  dials: Dials;
  grants: Grant[];
  reported: { decision_id: string; outcome: string; final?: string | number; note?: string }[];
  acted_today: number;
  deleted: boolean;
}

const USER = "usr_founder";
const g = globalThis as unknown as { __nodMock?: MockState };

function iso(minsAgo: number): string {
  return new Date(Date.now() - minsAgo * 60_000).toISOString();
}

function seed(): MockState {
  return {
    asks: [
      { decision_id: "dec_1", agent: "agt_claude_code", domain: "coding", ts: iso(12),
        summary: "Push 3 commits to origin/main", why: "You usually check pushes to main before they go out." },
      { decision_id: "dec_2", agent: "agt_travel", domain: "travel", ts: iso(95),
        summary: "Book United 8:05am nonstop SFO → JFK, $412", why: "You tend to pick morning nonstops, but this is above your usual fare." },
      { decision_id: "dec_3", agent: "agt_inbox", domain: "email", ts: iso(240),
        summary: "Decline Thursday's vendor call", why: "You've declined similar vendor calls, but not with this sender." },
      { decision_id: "dec_4", agent: "agt_pay", domain: "payments", ts: iso(600),
        summary: "Renew personify.dev for $14", why: "Payments are set to always ask." },
    ],
    answered: 0,
    dials: { coding: "medium", travel: "low", email: "low", payments: "off" },
    grants: [
      { user: USER, agent: "agt_claude_code", domains: ["coding"], expires_at: null, created_at: iso(60 * 24 * 20), revoked_at: null },
      { user: USER, agent: "agt_travel", domains: ["travel", "payments"], expires_at: new Date(Date.now() + 14 * 864e5).toISOString(), created_at: iso(60 * 24 * 5), revoked_at: null },
      { user: USER, agent: "agt_inbox", domains: ["email"], expires_at: null, created_at: iso(60 * 24 * 2), revoked_at: null },
    ],
    reported: [],
    acted_today: 17,
    deleted: false,
  };
}

export function store(): MockState {
  return (g.__nodMock ??= seed());
}

export function resetMock(): void {
  g.__nodMock = seed();
}

export const mock = {
  async asks(since: string): Promise<AskItem[]> {
    const s = store();
    return s.asks.filter((a) => a.ts >= since).sort((a, b) => b.ts.localeCompare(a.ts));
  },
  async report(decision_id: string, outcome: string, final?: string | number, note?: string) {
    const s = store();
    s.asks = s.asks.filter((a) => a.decision_id !== decision_id);
    s.answered += 1;
    s.reported.push({ decision_id, outcome, final, note });
    return { ok: true as const, outcome_id: `out_${s.reported.length}`, applied: true };
  },
  async dials(): Promise<Dials> { return { ...store().dials }; },
  async setDials(d: Dials): Promise<Dials> { store().dials = { ...d }; return { ...store().dials }; },
  async trust(): Promise<TrustSummary> {
    const s = store();
    const weekMs = 7 * 864e5;
    const start = Date.now() - 3 * weekMs;
    const history = [31, 26, 22];
    return {
      acted_today: s.acted_today,
      asked_today: s.asks.length + s.answered,
      weeks: [
        ...history.map((asks, i) => ({ week_start: new Date(start + i * weekMs).toISOString().slice(0, 10), asks })),
        { week_start: new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10), asks: 9 + s.answered + s.asks.length },
      ],
    };
  },
  async grants(): Promise<Grant[]> { return store().grants.map((x) => ({ ...x })); },
  async grant(req: GrantRequest): Promise<Grant> {
    const s = store();
    if (req.revoke) {
      const hit = s.grants.find((x) => x.agent === req.agent && !x.revoked_at);
      if (hit) hit.revoked_at = new Date().toISOString();
      return { ...(hit ?? { user: USER, agent: req.agent, domains: req.domains, expires_at: null, created_at: new Date().toISOString(), revoked_at: new Date().toISOString() }) };
    }
    const created: Grant = { user: USER, agent: req.agent, domains: req.domains, expires_at: req.expires_at ?? null, created_at: new Date().toISOString(), revoked_at: null };
    s.grants.push(created);
    return { ...created };
  },
  async export(): Promise<ProfileExport> {
    const s = store();
    return { user: USER, exported_at: new Date().toISOString(), grants: s.grants, state: [], calibration: [], decisions: [], outcomes: [] };
  },
  async deleteMe(): Promise<void> {
    resetMock();
    const s = store();
    s.asks = []; s.grants = []; s.dials = {}; s.acted_today = 0; s.deleted = true;
  },
};
