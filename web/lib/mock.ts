import "server-only";
import type { DialLevel, MeAsk, MeAsksResponse, MeDialsResponse, MeGrantsResponse, MeTrustResponse, ProfileExport, GrantRequest } from "./types";

/** In-memory stand-in for the Decision API until Track B lands /v1/me/*. Returns the shared shapes. */
interface MockState {
  asks: MeAsk[];
  answered: number;
  dials: Map<string, DialLevel>;
  grants: MeGrantsResponse["grants"];
  reported: { decision_id: string; outcome: string; note?: string }[];
  handled: number;
}

const USER = "usr_founder";
const g = globalThis as unknown as { __nodMock?: MockState };
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString();
const yesNo = (instructions: string) => [{ name: "go", type: "noul" as const, instructions }];

function seed(): MockState {
  return {
    asks: [
      { decision_id: "dec_1", ts: iso(12), agent: { id: "agt_claude_code", name: "Claude Code" }, domain: "coding",
        summary: "Push 3 commits to origin/main", questions: yesNo("Push now?"), why: "You usually check pushes to main before they go out." },
      { decision_id: "dec_2", ts: iso(95), agent: { id: "agt_travel", name: "Travel agent" }, domain: "travel",
        summary: "Book United 8:05am nonstop SFO → JFK, $412", questions: yesNo("Book it?"), why: "You tend to pick morning nonstops, but this is above your usual fare." },
      { decision_id: "dec_3", ts: iso(240), agent: { id: "agt_inbox", name: "Inbox agent" }, domain: "email",
        summary: "Decline Thursday's vendor call", questions: yesNo("Decline?"), why: "You've declined similar vendor calls, but not with this sender." },
      { decision_id: "dec_4", ts: iso(600), agent: { id: "agt_pay", name: "Payments agent" }, domain: "payments",
        summary: "Renew personify.dev for $14", questions: yesNo("Renew?"), why: "Payments are set to always ask." },
    ],
    answered: 0,
    dials: new Map<string, DialLevel>([["coding", "medium"], ["travel", "low"], ["email", "low"], ["payments", "off"]]),
    grants: [
      { user: USER, agent: "agt_claude_code", agent_name: "Claude Code", domains: ["coding"], expires_at: null, created_at: iso(60 * 24 * 20), revoked_at: null },
      { user: USER, agent: "agt_travel", agent_name: "Travel agent", domains: ["travel", "payments"], expires_at: new Date(Date.now() + 14 * 864e5).toISOString(), created_at: iso(60 * 24 * 5), revoked_at: null },
      { user: USER, agent: "agt_inbox", agent_name: "Inbox agent", domains: ["email"], expires_at: null, created_at: iso(60 * 24 * 2), revoked_at: null },
    ],
    reported: [],
    handled: 17,
  };
}

export const store = (): MockState => (g.__nodMock ??= seed());
export const resetMock = (): void => { g.__nodMock = seed(); };

export const mock = {
  async asks(since: string): Promise<MeAsksResponse> {
    const s = store();
    return { asks: s.asks.filter((a) => a.ts >= since).sort((a, b) => b.ts.localeCompare(a.ts)), handled_count: s.handled };
  },
  async report(decision_id: string, outcome: string, note?: string) {
    const s = store();
    s.asks = s.asks.filter((a) => a.decision_id !== decision_id);
    s.answered += 1;
    s.reported.push({ decision_id, outcome, note });
    return { ok: true as const, outcome_id: `out_${s.reported.length}`, applied: true };
  },
  async dials(): Promise<MeDialsResponse> {
    return { dials: [...store().dials].map(([domain, level]) => ({ domain, level })) };
  },
  async putDial(domain: string, level: DialLevel): Promise<MeDialsResponse> {
    store().dials.set(domain, level);
    return mock.dials();
  },
  async trust(): Promise<MeTrustResponse> {
    const s = store();
    const weekMs = 7 * 864e5;
    const hist = [{ acted: 80, asked: 31 }, { acted: 96, asked: 26 }, { acted: 110, asked: 22 }];
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return {
      today: { acted: s.handled, asked: s.asks.length + s.answered },
      weeks: [
        ...hist.map((w, i) => ({ week_start: day(Date.now() - (3 - i) * weekMs), ...w })),
        { week_start: day(Date.now() - 6 * 864e5), acted: 120 + s.handled, asked: 9 + s.asks.length + s.answered },
      ],
    };
  },
  async grants(): Promise<MeGrantsResponse> {
    return { grants: store().grants.map((x) => ({ ...x })) };
  },
  async grant(req: GrantRequest): Promise<MeGrantsResponse> {
    const s = store();
    if (req.revoke) {
      const hit = s.grants.find((x) => x.agent === req.agent && !x.revoked_at);
      if (hit) hit.revoked_at = new Date().toISOString();
      return { grants: s.grants.map((x) => ({ ...x })) };
    }
    s.grants.push({ user: USER, agent: req.agent, agent_name: req.agent, domains: req.domains, expires_at: req.expires_at ?? null, created_at: new Date().toISOString(), revoked_at: null });
    return { grants: s.grants.map((x) => ({ ...x })) };
  },
  async export(): Promise<ProfileExport> {
    return { user: USER, exported_at: new Date().toISOString(), grants: store().grants, state: [], calibration: [], decisions: [], outcomes: [] };
  },
  async deleteMe(): Promise<void> {
    const s = seed();
    s.asks = []; s.grants = []; s.dials = new Map(); s.handled = 0;
    g.__nodMock = s;
  },
};
