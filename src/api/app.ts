import { Hono } from "hono";
import type {
  Answer, CalibrationKey, Calibrator, DecideAction, DecideResponse, DecisionEngine, DecisionRecord,
  Grant, ProfileExport, RawScore, ReportOutcomeResponse, UserId,
} from "../shared/decision.js";
import { DIAL_THRESHOLDS } from "../shared/decision.js";
import { EngineRefusalError } from "../core/engine/refusal.js";
import type { UserStateService } from "../core/state/userState.js";
import type { Store } from "../core/store/store.js";
import { adminAuth, agentAuth, userAuth, type Env, type UserAuthenticator } from "./auth.js";
import { stateDigest } from "./digest.js";
import type { RateLimiter } from "./ratelimit.js";
import { meRouter } from "./me.js";
import { isHydrating } from "./persistentCalibrator.js";
import { deriveTruths } from "./truth.js";
import { parseDecide, parseGrant, parseOutcome, ValidationError } from "./validate.js";

export interface AppDeps {
  store: Store;
  engine: DecisionEngine;
  calibrator: Calibrator;
  state: UserStateService;
  limiter: RateLimiter;
  userAuth: UserAuthenticator;
  /** sha256 of the admin key; null disables /v1/metrics. */
  adminKeyHash: string | null;
  now?: () => Date;
  /** Run slow post-outcome work (lesson extraction) off the request path, e.g. Vercel waitUntil. Default: awaited. */
  defer?: (p: Promise<unknown>) => void;
}

/** JSON cannot carry Infinity (dial "off"); a large finite threshold means "never act". */
export const wireThreshold = (t: number): number => (Number.isFinite(t) ? t : 1e9);

/** Confidence the answer is right: for yes/no it is the stronger side. */
const confidenceOf = (a: Answer): number => ("confidence" in a ? a.confidence : Math.max(a.value, 1 - a.value));

export function createApp(deps: AppDeps) {
  const { store, engine, calibrator, state, limiter } = deps;
  const now = deps.now ?? (() => new Date());
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof ValidationError) return c.json({ error: "invalid_request", message: err.message }, 400);
    if (err instanceof SyntaxError) return c.json({ error: "invalid_request", message: "Body must be valid JSON." }, 400);
    console.error("unhandled", err instanceof Error ? err.name : "error"); // never log bodies, keys or context
    return c.json({ error: "internal", message: "Internal error." }, 500);
  });

  app.get("/healthz", (c) => c.json({ ok: true }));

  // ── POST /v1/decide ────────────────────────────────────────────
  app.post("/v1/decide", agentAuth(store), async (c) => {
    const started = performance.now();
    const agent = c.get("agent");
    const rl = await limiter.take(agent.id);
    if (!rl.ok) {
      c.header("Retry-After", String(Math.ceil(rl.retryAfterMs / 1000)));
      return c.json({ error: "rate_limited", message: "Too many requests." }, 429);
    }
    const req = parseDecide(await c.req.json());
    if (req.agent !== agent.id) return c.json({ error: "forbidden", message: "agent does not match the key." }, 403);

    if (!(await store.hasActiveGrant(req.user, agent.id, req.domain, now()))) {
      await store.audit({ actor: agent.id, action: "decide", user: (await store.userExists(req.user)) ? req.user : null, meta: { denied: "no_grant", domain: req.domain } });
      return c.json({ error: "grant_required", message: "The user has not granted this agent access to this domain." }, 403);
    }

    const [holdout, dial, userState] = await Promise.all([
      store.isHoldout(req.user, req.domain),
      store.getDial(req.user, req.domain),
      state.load(req.user, req.domain),
    ]);
    const threshold = DIAL_THRESHOLDS[dial];

    let out;
    try {
      out = await engine.score({ domain: req.domain, state: req.state, ...(req.context ? { context: req.context } : {}), questions: req.questions, userState });
    } catch (e) {
      if (e instanceof EngineRefusalError) {
        await store.audit({ actor: agent.id, action: "decide", user: req.user, meta: { refused: e.reason, domain: req.domain } });
        return c.json({ error: "refused", reason: e.reason, message: e.message }, 422);
      }
      console.error("engine_error", e instanceof Error ? e.name : "error");
      return c.json({ error: "engine_unavailable", message: "The decision engine failed. Fall back to default behavior." }, 502);
    }

    const answers: Record<string, Answer> = {};
    const versions = new Set<string>();
    for (const [name, raw] of Object.entries(out.raw) as [string, RawScore][]) {
      const key: CalibrationKey = { user: req.user, domain: req.domain, question_type: raw.type };
      const cal = await calibrator.calibrate(key, raw);
      answers[name] = cal.answer;
      versions.add(cal.version);
    }

    const minConf = Math.min(...Object.values(answers).map(confidenceOf));
    const shadow = req.shadow === true;
    const suppressed = shadow || holdout; // logged and scored, never shown or acted on
    let action: DecideAction = minConf >= threshold ? "act" : req.state.urgent === true ? "interrupt" : "ask";
    if (suppressed) action = "ask";

    const latency_ms = Math.round(performance.now() - started);
    const rec = await store.insertDecision({
      user: req.user, agent: agent.id, domain: req.domain,
      // Raw state and `context` are never stored. `__why` is the short engine reason, kept so Nod can show it.
      state_digest: { ...stateDigest(req.state), __why: out.why },
      questions: req.questions, raw: out.raw, answers, action, threshold,
      engine_version: out.engine_version, calibration_version: [...versions].sort().join(","),
      shadow, holdout, latency_ms, cost_usd: out.cost_usd,
    });
    await store.audit({ actor: agent.id, action: "decide", user: req.user, ref: rec.id, meta: { domain: req.domain, action, shadow, holdout } });

    const body: DecideResponse = {
      decision_id: rec.id,
      // Holdout users never get suggestions: answers are withheld and the caller is told to treat it as shadow.
      answers: holdout ? {} : answers,
      action, threshold: wireThreshold(threshold),
      why: holdout ? "" : out.why,
      latency_ms, engine_version: out.engine_version,
      shadow: suppressed,
    };
    return c.json(body);
  });

  // ── POST /v1/report_outcome ────────────────────────────────────
  app.post("/v1/report_outcome", agentAuth(store), async (c) => {
    const agent = c.get("agent");
    const rl = await limiter.take(agent.id);
    if (!rl.ok) {
      c.header("Retry-After", String(Math.ceil(rl.retryAfterMs / 1000)));
      return c.json({ error: "rate_limited", message: "Too many requests." }, 429);
    }
    const req = parseOutcome(await c.req.json());
    const decision = await store.getDecision(req.decision_id);
    if (!decision || decision.agent !== agent.id) return c.json({ error: "not_found", message: "Unknown decision." }, 404);
    if (!(await store.hasActiveGrant(decision.user, agent.id, decision.domain, now()))) {
      return c.json({ error: "grant_required", message: "Grant revoked or expired." }, 403);
    }
    const body = await applyOutcome(decision, req, agent.id);
    return c.json(body);
  });

  /** Shared by agents and by the user's own swipes in Nod. */
  async function applyOutcome(decision: DecisionRecord, req: ReturnType<typeof parseOutcome>, actor: string): Promise<ReportOutcomeResponse> {
    // A durable calibrator must load this user's history BEFORE the new outcome exists, or replay would count it twice.
    if (isHydrating(calibrator)) await calibrator.hydrate(decision.user, decision.domain);
    const outcome = await store.insertOutcome({ ...req });
    let applied = false;
    // Calibration: seconds-scale update, one observe per labelled question.
    const truths = deriveTruths(decision, outcome);
    for (const [name, truth] of Object.entries(truths)) {
      const raw = decision.raw[name];
      if (!raw) continue;
      await calibrator.observe({ user: decision.user, domain: decision.domain, question_type: raw.type }, raw, truth);
      applied = true;
    }
    const learn = state.learn(decision, outcome);
    if (deps.defer) deps.defer(learn);
    else if (await learn) applied = true;
    await store.audit({ actor, action: "report_outcome", user: decision.user, ref: decision.id, meta: { outcome: req.outcome, signal: req.signal } });
    return { ok: true, outcome_id: outcome.id, applied };
  }

  // ── profile (user-authenticated): grants, export, delete ───────
  const profile = new Hono<Env>();
  profile.use("*", userAuth(deps.userAuth));
  profile.use("/:user/*", async (c, next) => {
    if (c.req.param("user") !== c.get("user")) return c.json({ error: "forbidden", message: "Key does not belong to this user." }, 403);
    await next();
  });
  profile.get("/:user/grants", async (c) => c.json(await store.listGrants(c.get("user"))));
  profile.post("/:user/grants", async (c) => c.json(...(await changeGrant(c.get("user"), await c.req.json()))));
  profile.get("/:user/export", async (c) => c.json(await exportProfile(c.get("user"))));
  profile.delete("/:user", async (c) => c.json(await deleteProfile(c.get("user"))));
  app.route("/v1/profile", profile);

  async function changeGrant(user: UserId, body: unknown): Promise<[Grant | { error: string; message: string }, 200 | 404]> {
    const req = parseGrant(body);
    if (req.revoke) {
      const g = await store.revokeGrant(user, req.agent);
      if (!g) return [{ error: "not_found", message: "No grant for that agent." }, 404];
      await store.audit({ actor: user, action: "revoke", user, ref: req.agent });
      return [g, 200];
    }
    if (!(await store.agentExists(req.agent))) return [{ error: "not_found", message: "Unknown agent." }, 404];
    const g = await store.upsertGrant({ user, agent: req.agent, domains: req.domains, expires_at: req.expires_at ?? null });
    await store.audit({ actor: user, action: "grant", user, ref: req.agent, meta: { domains: req.domains, expires_at: g.expires_at } });
    return [g, 200];
  }

  async function exportProfile(user: UserId): Promise<ProfileExport> {
    const out = await store.exportUser(user, (q) => state.loadAll(user, q));
    await store.audit({ actor: user, action: "export", user });
    return out;
  }

  async function deleteProfile(user: UserId) {
    const existed = await store.deleteUser(user, user);
    return { ok: true as const, deleted: existed };
  }

  app.route("/v1/me", meRouter(store, deps.userAuth, { applyOutcome, changeGrant, exportProfile, deleteProfile }, now));

  // ── GET /v1/metrics (admin) ────────────────────────────────────
  app.get("/v1/metrics", adminAuth(deps.adminKeyHash), async (c) => c.json(await store.metrics()));

  return Object.assign(app, { internals: { applyOutcome, changeGrant, exportProfile, deleteProfile } });
}

export type PersonifyApp = ReturnType<typeof createApp>;
