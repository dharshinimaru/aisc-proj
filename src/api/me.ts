import { Hono } from "hono";
import type {
  DecisionRecord, DialLevel, MeAsk, MeAsksResponse, MeDialsResponse, MeDialsUpdate, MeGrantsResponse,
  MeTrustResponse, ReportOutcomeRequest, ReportOutcomeResponse, UserId,
} from "../shared/decision.js";
import { redact } from "../core/state/redact.js";
import type { Store } from "../core/store/store.js";
import { userAuth, type Env, type UserAuthenticator } from "./auth.js";
import { idStr, parseGrant, parseOutcome, ValidationError } from "./validate.js";

export interface MeInternals {
  applyOutcome(d: DecisionRecord, req: ReportOutcomeRequest, actor: string): Promise<ReportOutcomeResponse>;
  changeGrant(user: UserId, body: unknown): Promise<[unknown, 200 | 404]>;
  exportProfile(user: UserId): Promise<unknown>;
  deleteProfile(user: UserId): Promise<unknown>;
}

const LEVELS: DialLevel[] = ["off", "low", "medium", "high"];
const DAY = 86_400_000;

/**
 * User-scoped API for the Nod web app. Authenticated with a user key; every handler is scoped to
 * the key's own user. Responses carry no probabilities, thresholds or calibration — except
 * GET /me/export, which is the user's complete data export.
 */
export function meRouter(store: Store, auth: UserAuthenticator, internals: MeInternals, now: () => Date) {
  const me = new Hono<Env>();
  me.use("*", userAuth(auth));

  const dialsOf = async (user: UserId): Promise<MeDialsResponse> => {
    const set = await store.listDials(user);
    // Domains an agent can act in but the user has not dialed yet show at the default level (what decide applies).
    for (const g of await store.listGrants(user)) {
      if (g.revoked_at) continue;
      for (const d of g.domains) if (d !== "*" && !(d in set)) set[d] = "low";
    }
    return { dials: Object.entries(set).map(([domain, level]) => ({ domain, level })).sort((a, b) => a.domain.localeCompare(b.domain)) };
  };

  me.get("/asks", async (c) => {
    const user = c.get("user");
    const raw = c.req.query("since");
    let since = new Date(now().getTime() - DAY);
    if (raw !== undefined) {
      since = new Date(raw);
      if (Number.isNaN(since.getTime())) throw new ValidationError("since must be an ISO 8601 timestamp");
    }
    const rows = await store.listAsks(user, since);
    const asks: MeAsk[] = rows.map((r) => {
      const qs = Object.entries(r.questions);
      return {
        decision_id: r.decision_id, ts: r.ts, agent: { id: r.agent, name: r.agent_name }, domain: r.domain,
        // Raw state is never stored; the agent's own question text is the one-line description of what it wants.
        summary: redact(qs[0]?.[1].instructions ?? "", 200),
        questions: qs.map(([name, q]) => ({
          name, type: q.type, instructions: q.instructions, ...(q.type === "choice" ? { options: q.options } : {}),
        })),
        why: r.why,
      };
    });
    const body: MeAsksResponse = { asks, handled_count: await store.handledCount(user, since) };
    return c.json(body);
  });

  me.get("/dials", async (c) => c.json(await dialsOf(c.get("user"))));
  me.put("/dials", async (c) => {
    const user = c.get("user");
    const b = (await c.req.json()) as Partial<MeDialsUpdate> | null;
    if (!b || typeof b !== "object") throw new ValidationError("body must be an object");
    const domain = idStr(b.domain, "domain");
    if (!LEVELS.includes(b.level as DialLevel)) throw new ValidationError(`level must be one of ${LEVELS.join(", ")}`);
    await store.setDial(user, domain, b.level as DialLevel);
    await store.audit({ actor: user, action: "grant", user, ref: domain, meta: { dial: b.level } });
    return c.json(await dialsOf(user));
  });

  me.get("/trust", async (c) => {
    const body: MeTrustResponse = await store.trustMeter(c.get("user"), now());
    return c.json(body);
  });

  const grants = async (user: UserId): Promise<MeGrantsResponse> => ({ grants: await store.listGrantsWithAgentNames(user) });
  me.get("/grants", async (c) => c.json(await grants(c.get("user"))));
  // POST is revoke-only here ("one-tap revoke"); granting goes through /v1/profile/{user}/grants.
  me.post("/grants", async (c) => {
    const user = c.get("user");
    const body = await c.req.json();
    if (!parseGrant(body).revoke) throw new ValidationError("Only revoke is supported here; send revoke: true.");
    const [res, status] = await internals.changeGrant(user, body);
    if (status !== 200) return c.json(res as object, status);
    return c.json(await grants(user));
  });

  // A swipe in the deck: the user's own explicit label for one of their decisions.
  me.post("/outcomes", async (c) => {
    const user = c.get("user");
    const raw = (await c.req.json()) as Record<string, unknown>;
    const req = parseOutcome({ ...raw, signal: "explicit" }); // a swipe is always an explicit label
    const decision = await store.getDecision(req.decision_id);
    if (!decision || decision.user !== user) return c.json({ error: "not_found", message: "Unknown decision." }, 404);
    return c.json(await internals.applyOutcome(decision, req, user));
  });

  me.get("/export", async (c) => c.json(await internals.exportProfile(c.get("user"))));
  me.delete("/", async (c) => c.json(await internals.deleteProfile(c.get("user"))));
  return me;
}
