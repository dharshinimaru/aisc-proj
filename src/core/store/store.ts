/**
 * Outcome store + identity tables over Postgres.
 *
 * Append-only: `decisions` and `outcomes` expose INSERT and SELECT only. The single exception is
 * `deleteUser`, which implements DELETE /v1/profile/{user} and removes everything for that user.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  AgentId,
  CalibrationParams,
  DecisionId,
  DecisionRecord,
  DialLevel,
  Domain,
  Grant,
  OutcomeRecord,
  ProfileExport,
  UserId,
  UserStateSnapshot,
} from "../../shared/decision.js";
import type { Db, Queryable, Row } from "./db.js";

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
let lastMs = 0;
let seq = 0;
/**
 * Ids sort in creation order within a process: 12 hex of ms timestamp, a 4-hex sequence, then 16 hex random.
 * Queries order by (ts, id), so two rows that land in the same timestamp tick still come back in insert order
 * (matters for "the latest outcome is the label" and for replaying outcomes into the calibrator).
 */
export const newId = (prefix: string): string => {
  const ms = Math.max(Date.now(), lastMs);
  seq = ms === lastMs ? seq + 1 : 0;
  if (seq > 0xffff) { lastMs = ms + 1; seq = 0; } else lastMs = ms;
  return `${prefix}_${lastMs.toString(16).padStart(12, "0")}${seq.toString(16).padStart(4, "0")}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
};

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));
const json = (v: unknown): string => JSON.stringify(v);

export interface AgentRow {
  id: AgentId;
  owner: string;
  name: string;
}

export interface MetricsSummary {
  decisions: number;
  p50_latency_ms: number | null;
  p99_latency_ms: number | null;
  cost_per_decision_usd: number | null;
  total_cost_usd: number;
  /** Fraction of non-shadow-or-shadow decisions that have at least one reported outcome. */
  outcome_reporting_rate: number | null;
}

/** A decision awaiting the user in Nod. Deliberately has no answers/probabilities. */
export interface AskRow {
  decision_id: DecisionId;
  agent: AgentId;
  agent_name: string;
  domain: Domain;
  ts: string;
  questions: DecisionRecord["questions"];
  why: string;
}

export class Store {
  constructor(readonly db: Db) {}

  // ── users, agents ──────────────────────────────────────────────

  async ensureUser(user: UserId, q: Queryable = this.db): Promise<void> {
    await q.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [user]);
  }

  async userExists(user: UserId): Promise<boolean> {
    return (await this.db.query("SELECT 1 FROM users WHERE id = $1", [user])).length > 0;
  }

  async isHoldout(user: UserId, domain: Domain): Promise<boolean> {
    const rows = await this.db.query<{ holdout: Record<string, boolean> }>(
      "SELECT holdout FROM users WHERE id = $1",
      [user],
    );
    return rows[0]?.holdout?.[domain] === true;
  }

  async setHoldout(user: UserId, domain: Domain, value: boolean): Promise<void> {
    await this.ensureUser(user);
    await this.db.query(
      "UPDATE users SET holdout = jsonb_set(holdout, ARRAY[$2]::text[], $3::jsonb) WHERE id = $1",
      [user, domain, json(value)],
    );
  }

  /** Stores only the sha256 of the key. Returns the agent id. */
  async createAgent(args: { id?: AgentId; owner: string; name: string; apiKey: string }): Promise<AgentId> {
    const id = args.id ?? newId("agt");
    await this.db.query(
      "INSERT INTO agents (id, owner, name, api_key_hash) VALUES ($1,$2,$3,$4)",
      [id, args.owner, args.name, sha256(args.apiKey)],
    );
    return id;
  }

  async agentByKey(apiKey: string): Promise<AgentRow | null> {
    const rows = await this.db.query<{ id: string; owner: string; name: string }>(
      "SELECT id, owner, name FROM agents WHERE api_key_hash = $1",
      [sha256(apiKey)],
    );
    return rows[0] ?? null;
  }

  async agentExists(agent: AgentId): Promise<boolean> {
    return (await this.db.query("SELECT 1 FROM agents WHERE id = $1", [agent])).length > 0;
  }

  // ── grants ─────────────────────────────────────────────────────

  private toGrant(r: Row): Grant {
    return {
      user: r.user_id as string,
      agent: r.agent_id as string,
      domains: r.domains as string[],
      expires_at: isoOrNull(r.expires_at),
      created_at: iso(r.created_at),
      revoked_at: isoOrNull(r.revoked_at),
    };
  }

  async upsertGrant(g: { user: UserId; agent: AgentId; domains: Domain[]; expires_at?: string | null }): Promise<Grant> {
    await this.ensureUser(g.user);
    const rows = await this.db.query(
      `INSERT INTO grants (user_id, agent_id, domains, expires_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, agent_id)
       DO UPDATE SET domains = EXCLUDED.domains, expires_at = EXCLUDED.expires_at, revoked_at = NULL, created_at = now()
       RETURNING *`,
      [g.user, g.agent, g.domains, g.expires_at ?? null],
    );
    return this.toGrant(rows[0]!);
  }

  /** Marks the grant revoked (row kept for audit). Returns null if no grant exists. */
  async revokeGrant(user: UserId, agent: AgentId): Promise<Grant | null> {
    const rows = await this.db.query(
      "UPDATE grants SET revoked_at = now() WHERE user_id = $1 AND agent_id = $2 RETURNING *",
      [user, agent],
    );
    return rows[0] ? this.toGrant(rows[0]) : null;
  }

  async getGrant(user: UserId, agent: AgentId): Promise<Grant | null> {
    const rows = await this.db.query("SELECT * FROM grants WHERE user_id = $1 AND agent_id = $2", [user, agent]);
    return rows[0] ? this.toGrant(rows[0]) : null;
  }

  async listGrants(user: UserId, q: Queryable = this.db): Promise<Grant[]> {
    const rows = await q.query("SELECT * FROM grants WHERE user_id = $1 ORDER BY created_at", [user]);
    return rows.map((r) => this.toGrant(r));
  }

  /** Grant check: agent × domain × expiry × not revoked. */
  async hasActiveGrant(user: UserId, agent: AgentId, domain: Domain, now = new Date()): Promise<boolean> {
    const g = await this.getGrant(user, agent);
    if (!g || g.revoked_at) return false;
    if (g.expires_at && new Date(g.expires_at).getTime() <= now.getTime()) return false;
    return g.domains.includes(domain) || g.domains.includes("*");
  }

  // ── dials ──────────────────────────────────────────────────────

  async getDial(user: UserId, domain: Domain, fallback: DialLevel = "low"): Promise<DialLevel> {
    const rows = await this.db.query<{ level: DialLevel }>(
      "SELECT level FROM dials WHERE user_id = $1 AND domain = $2",
      [user, domain],
    );
    return rows[0]?.level ?? fallback;
  }

  async listDials(user: UserId): Promise<Record<Domain, DialLevel>> {
    const rows = await this.db.query<{ domain: string; level: DialLevel }>(
      "SELECT domain, level FROM dials WHERE user_id = $1",
      [user],
    );
    return Object.fromEntries(rows.map((r) => [r.domain, r.level]));
  }

  async setDial(user: UserId, domain: Domain, level: DialLevel): Promise<void> {
    await this.ensureUser(user);
    await this.db.query(
      `INSERT INTO dials (user_id, domain, level) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, domain) DO UPDATE SET level = EXCLUDED.level, updated_at = now()`,
      [user, domain, level],
    );
  }

  // ── decisions (append-only) ────────────────────────────────────

  async insertDecision(d: Omit<DecisionRecord, "id" | "ts"> & { id?: DecisionId }): Promise<DecisionRecord> {
    await this.ensureUser(d.user);
    const id = d.id ?? newId("dec");
    const rows = await this.db.query(
      `INSERT INTO decisions
        (id, user_id, agent_id, domain, state_digest, questions, raw, answers, action, threshold,
         engine_version, calibration_version, shadow, holdout, latency_ms, cost_usd)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING ts`,
      [
        id, d.user, d.agent, d.domain, json(d.state_digest), json(d.questions), json(d.raw), json(d.answers),
        d.action,
        // JSON/DOUBLE PRECISION cannot hold Infinity ("off" dial): store a large finite sentinel.
        Number.isFinite(d.threshold) ? d.threshold : 1e9,
        d.engine_version, d.calibration_version, d.shadow, d.holdout, Math.round(d.latency_ms), d.cost_usd,
      ],
    );
    return { ...d, id, ts: iso(rows[0]!.ts) };
  }

  private toDecision(r: Row): DecisionRecord {
    const threshold = r.threshold as number;
    return {
      id: r.id as string,
      user: r.user_id as string,
      agent: r.agent_id as string,
      domain: r.domain as string,
      ts: iso(r.ts),
      state_digest: r.state_digest as DecisionRecord["state_digest"],
      questions: r.questions as DecisionRecord["questions"],
      raw: r.raw as DecisionRecord["raw"],
      answers: r.answers as DecisionRecord["answers"],
      action: r.action as DecisionRecord["action"],
      threshold: threshold >= 1e9 ? Number.POSITIVE_INFINITY : threshold,
      engine_version: r.engine_version as string,
      calibration_version: r.calibration_version as string,
      shadow: r.shadow as boolean,
      holdout: r.holdout as boolean,
      latency_ms: r.latency_ms as number,
      cost_usd: r.cost_usd as number,
    };
  }

  async getDecision(id: DecisionId): Promise<DecisionRecord | null> {
    const rows = await this.db.query("SELECT * FROM decisions WHERE id = $1", [id]);
    return rows[0] ? this.toDecision(rows[0]) : null;
  }

  async listDecisions(user: UserId, q: Queryable = this.db): Promise<DecisionRecord[]> {
    const rows = await q.query("SELECT * FROM decisions WHERE user_id = $1 ORDER BY ts, id", [user]);
    return rows.map((r) => this.toDecision(r));
  }

  async recentDecisionIds(user: UserId, domain: Domain, limit = 20): Promise<DecisionId[]> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT d.id FROM decisions d
       WHERE d.user_id = $1 AND d.domain = $2 AND EXISTS (SELECT 1 FROM outcomes o WHERE o.decision_id = d.id)
       ORDER BY d.ts DESC LIMIT $3`,
      [user, domain, limit],
    );
    return rows.map((r) => r.id);
  }

  // ── outcomes (append-only) ─────────────────────────────────────

  async insertOutcome(o: Omit<OutcomeRecord, "id" | "ts"> & { id?: string }): Promise<OutcomeRecord> {
    const id = o.id ?? newId("out");
    const rows = await this.db.query(
      `INSERT INTO outcomes (id, decision_id, outcome, final, finals, signal, note)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7) RETURNING ts`,
      [
        id, o.decision_id, o.outcome,
        o.final === undefined ? null : json(o.final),
        o.finals === undefined ? null : json(o.finals),
        o.signal, o.note ?? null,
      ],
    );
    return { ...o, id, ts: iso(rows[0]!.ts) };
  }

  private toOutcome(r: Row): OutcomeRecord {
    const out: OutcomeRecord = {
      id: r.id as string,
      decision_id: r.decision_id as string,
      ts: iso(r.ts),
      outcome: r.outcome as OutcomeRecord["outcome"],
      signal: r.signal as OutcomeRecord["signal"],
    };
    if (r.final != null) out.final = r.final as string | number;
    if (r.finals != null) out.finals = r.finals as OutcomeRecord["finals"];
    if (r.note != null) out.note = r.note as string;
    return out;
  }

  async listOutcomesForDecision(decisionId: DecisionId): Promise<OutcomeRecord[]> {
    const rows = await this.db.query("SELECT * FROM outcomes WHERE decision_id = $1 ORDER BY ts, id", [decisionId]);
    return rows.map((r) => this.toOutcome(r));
  }

  async listOutcomes(user: UserId, q: Queryable = this.db): Promise<OutcomeRecord[]> {
    const rows = await q.query(
      `SELECT o.* FROM outcomes o JOIN decisions d ON d.id = o.decision_id
       WHERE d.user_id = $1 ORDER BY o.ts, o.id`,
      [user],
    );
    return rows.map((r) => this.toOutcome(r));
  }

  // ── audit ──────────────────────────────────────────────────────

  async audit(entry: {
    actor: string;
    action: "decide" | "report_outcome" | "grant" | "revoke" | "export" | "delete";
    user?: UserId | null;
    ref?: string | null;
    /** Metadata only. Never put keys, raw state or `context` here. */
    meta?: Record<string, unknown>;
  }, q: Queryable = this.db): Promise<void> {
    await q.query(
      "INSERT INTO audit_log (actor, action, user_id, ref_id, meta) VALUES ($1,$2,$3,$4,$5::jsonb)",
      [entry.actor, entry.action, entry.user ?? null, entry.ref ?? null, json(entry.meta ?? {})],
    );
  }

  async listAudit(user: UserId): Promise<{ ts: string; actor: string; action: string; ref: string | null }[]> {
    const rows = await this.db.query("SELECT ts, actor, action, ref_id FROM audit_log WHERE user_id = $1 ORDER BY id", [user]);
    return rows.map((r) => ({ ts: iso(r.ts), actor: r.actor as string, action: r.action as string, ref: (r.ref_id as string | null) ?? null }));
  }

  // ── calibration rows (read for export; written by the calibrator) ──

  async listCalibration(user: UserId, q: Queryable = this.db): Promise<CalibrationParams[]> {
    const rows = await q.query("SELECT params FROM calibration WHERE user_id = $1 ORDER BY domain, question_type", [user]);
    return rows.map((r) => r.params as CalibrationParams);
  }

  // ── user keys (user-scoped API) ────────────────────────────────

  /** Stores only the sha256 of the key. */
  async createUserKey(user: UserId, key: string): Promise<void> {
    await this.ensureUser(user);
    await this.db.query("INSERT INTO user_keys (key_hash, user_id) VALUES ($1,$2)", [sha256(key), user]);
  }

  async userByKey(key: string): Promise<UserId | null> {
    const rows = await this.db.query<{ user_id: string }>("SELECT user_id FROM user_keys WHERE key_hash = $1", [sha256(key)]);
    return rows[0]?.user_id ?? null;
  }

  // ── user-scoped views (Nod) ────────────────────────────────────
  // Nothing here selects `raw` or `answers`: /me responses carry no probabilities.

  /** Asks awaiting the user: shown (not shadow/holdout), ask|interrupt, since `since`, no explicit outcome yet. */
  async listAsks(user: UserId, since: Date): Promise<AskRow[]> {
    const rows = await this.db.query(
      `SELECT d.id, d.agent_id, a.name AS agent_name, d.domain, d.ts, d.questions, d.state_digest->>'__why' AS why
       FROM decisions d LEFT JOIN agents a ON a.id = d.agent_id
       WHERE d.user_id = $1 AND d.ts >= $2 AND d.action IN ('ask','interrupt')
         AND d.shadow = false AND d.holdout = false
         AND NOT EXISTS (SELECT 1 FROM outcomes o WHERE o.decision_id = d.id AND o.signal = 'explicit')
       ORDER BY d.ts DESC`,
      [user, since.toISOString()],
    );
    return rows.map((r) => ({
      decision_id: r.id as string,
      agent: r.agent_id as string,
      agent_name: (r.agent_name as string | null) ?? (r.agent_id as string),
      domain: r.domain as string,
      ts: iso(r.ts),
      questions: r.questions as DecisionRecord["questions"],
      why: (r.why as string | null) ?? "",
    }));
  }

  /** Decisions the agents acted on without asking since `since` (real decisions only). */
  async handledCount(user: UserId, since: Date): Promise<number> {
    const rows = await this.db.query<{ n: number | string }>(
      "SELECT count(*) AS n FROM decisions WHERE user_id = $1 AND ts >= $2 AND action = 'act' AND shadow = false AND holdout = false",
      [user, since.toISOString()],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Trust meter over real (non-shadow, non-holdout) decisions: today (UTC) and the last `weeks` ISO weeks, most recent last. */
  async trustMeter(user: UserId, now: Date, weeks = 8) {
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const monday = new Date(dayStart.getTime() - ((dayStart.getUTCDay() + 6) % 7) * 86_400_000);
    const first = new Date(monday.getTime() - (weeks - 1) * 7 * 86_400_000);
    const rows = await this.db.query<{ ts: Date; action: string }>(
      "SELECT ts, action FROM decisions WHERE user_id = $1 AND ts >= $2 AND shadow = false AND holdout = false",
      [user, first.toISOString()],
    );
    const today = { acted: 0, asked: 0 };
    const buckets = Array.from({ length: weeks }, (_, i) => ({
      week_start: new Date(first.getTime() + i * 7 * 86_400_000).toISOString().slice(0, 10), acted: 0, asked: 0,
    }));
    for (const r of rows) {
      const ts = new Date(r.ts);
      const key = r.action === "act" ? "acted" : "asked";
      if (ts >= dayStart) today[key]++;
      const idx = Math.floor((ts.getTime() - first.getTime()) / (7 * 86_400_000));
      if (idx >= 0 && idx < weeks) buckets[idx]![key]++;
    }
    return { today, weeks: buckets };
  }

  async listGrantsWithAgentNames(user: UserId): Promise<(Grant & { agent_name: string })[]> {
    const rows = await this.db.query(
      "SELECT g.*, a.name AS agent_name FROM grants g LEFT JOIN agents a ON a.id = g.agent_id WHERE g.user_id = $1 ORDER BY g.created_at",
      [user],
    );
    return rows.map((r) => ({ ...this.toGrant(r), agent_name: (r.agent_name as string | null) ?? (r.agent_id as string) }));
  }

  // ── metrics ────────────────────────────────────────────────────

  async metrics(): Promise<MetricsSummary> {
    const rows = await this.db.query<Record<string, number | string | null>>(
      `SELECT count(*) AS n,
              percentile_cont(0.5)  WITHIN GROUP (ORDER BY latency_ms) AS p50,
              percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms) AS p99,
              avg(cost_usd) AS avg_cost,
              coalesce(sum(cost_usd), 0) AS total_cost,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM outcomes o WHERE o.decision_id = decisions.id)) AS with_outcome
       FROM decisions`,
    );
    const r = rows[0]!;
    const n = Number(r.n);
    const num = (v: unknown) => (v == null ? null : Number(v));
    return {
      decisions: n,
      p50_latency_ms: num(r.p50),
      p99_latency_ms: num(r.p99),
      cost_per_decision_usd: num(r.avg_cost),
      total_cost_usd: Number(r.total_cost),
      outcome_reporting_rate: n === 0 ? null : Number(r.with_outcome) / n,
    };
  }

  // ── export and delete ──────────────────────────────────────────

  async exportUser(user: UserId, stateLoader: (q: Queryable) => Promise<UserStateSnapshot[]>): Promise<ProfileExport> {
    return this.db.tx(async (q) => ({
      user,
      exported_at: new Date().toISOString(),
      grants: await this.listGrants(user, q),
      state: await stateLoader(q),
      calibration: await this.listCalibration(user, q),
      decisions: await this.listDecisions(user, q),
      outcomes: await this.listOutcomes(user, q),
    }));
  }

  /**
   * DELETE /v1/profile/{user}: the only place decisions/outcomes are ever deleted.
   * FK cascades remove decisions, outcomes, grants, dials, user_state, lesson_candidates.
   * `calibration` and `audit_log` have no FK, so they are deleted explicitly. A tombstone audit row
   * keeps only a hash of the user id.
   */
  async deleteUser(user: UserId, actor: string): Promise<boolean> {
    return this.db.tx(async (q) => {
      const existed = (await q.query("SELECT 1 FROM users WHERE id = $1", [user])).length > 0;
      await q.query("DELETE FROM calibration WHERE user_id = $1", [user]);
      await q.query("DELETE FROM audit_log WHERE user_id = $1", [user]);
      await q.query("DELETE FROM users WHERE id = $1", [user]);
      // The actor is the user when self-serve: record a role, not the id, so no raw id survives deletion.
      await this.audit({ actor: actor === user ? "user" : actor, action: "delete", user: null, ref: sha256(user), meta: { existed } }, q);
      return existed;
    });
  }
}
