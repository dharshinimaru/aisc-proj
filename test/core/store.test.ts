import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgliteDb, type Db } from "../../src/core/store/db.js";
import { migrate } from "../../src/core/store/migrate.js";
import { Store, sha256 } from "../../src/core/store/store.js";
import type { DecisionRecord } from "../../src/shared/decision.js";

let db: Db;
let store: Store;

const decision = (over: Partial<DecisionRecord> = {}): Omit<DecisionRecord, "id" | "ts"> => ({
  user: "usr_a", agent: "agt_a", domain: "coding", state_digest: { k: 1 },
  questions: { q: { type: "noul", instructions: "ok?" } },
  raw: { q: { type: "noul", p: 0.7 } }, answers: { q: { value: 0.7 } },
  action: "ask", threshold: 0.9, engine_version: "e1", calibration_version: "c1",
  shadow: false, holdout: false, latency_ms: 120, cost_usd: 0.001, ...over,
});

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  store = new Store(db);
  await store.createAgent({ id: "agt_a", owner: "o", name: "A", apiKey: "key-a" });
});
afterEach(async () => db.close());

describe("store", () => {
  it("migration is idempotent", async () => {
    await migrate(db);
    await migrate(db);
  });

  it("stores only the sha256 of agent keys", async () => {
    const rows = await db.query<{ api_key_hash: string }>("SELECT api_key_hash FROM agents");
    expect(rows[0]!.api_key_hash).toBe(sha256("key-a"));
    expect((await store.agentByKey("key-a"))?.id).toBe("agt_a");
    expect(await store.agentByKey("nope")).toBeNull();
  });

  it("round-trips decisions and outcomes, including the off-dial infinite threshold", async () => {
    const d = await store.insertDecision(decision({ threshold: Number.POSITIVE_INFINITY }));
    const got = await store.getDecision(d.id);
    expect(got?.threshold).toBe(Number.POSITIVE_INFINITY);
    expect(got?.answers).toEqual({ q: { value: 0.7 } });
    await store.insertOutcome({ decision_id: d.id, outcome: "accepted", final: "x", signal: "explicit" });
    await store.insertOutcome({ decision_id: d.id, outcome: "returned", finals: { q: true }, signal: "implicit" });
    const outs = await store.listOutcomesForDecision(d.id);
    expect(outs.map((o) => o.outcome)).toEqual(["accepted", "returned"]);
    expect(outs[0]!.final).toBe("x");
  });

  it("returns outcomes in insert order even when timestamps tie", async () => {
    const d = await store.insertDecision(decision());
    const kinds = ["accepted", "rejected", "edited", "undone", "returned", "disputed"] as const;
    const sent: string[] = [];
    for (let i = 0; i < 30; i++) {
      const outcome = kinds[i % kinds.length]!;
      sent.push(outcome);
      await store.insertOutcome({ decision_id: d.id, outcome, signal: "explicit" });
    }
    expect((await store.listOutcomesForDecision(d.id)).map((o) => o.outcome)).toEqual(sent);
  });

  it("ids sort in creation order", async () => {
    const { newId } = await import("../../src/core/store/store.js");
    const ids = Array.from({ length: 5000 }, () => newId("out"));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("grants: domain, expiry and revocation", async () => {
    await store.upsertGrant({ user: "usr_a", agent: "agt_a", domains: ["coding"], expires_at: null });
    expect(await store.hasActiveGrant("usr_a", "agt_a", "coding")).toBe(true);
    expect(await store.hasActiveGrant("usr_a", "agt_a", "travel")).toBe(false);
    await store.upsertGrant({ user: "usr_a", agent: "agt_a", domains: ["coding"], expires_at: "2020-01-01T00:00:00Z" });
    expect(await store.hasActiveGrant("usr_a", "agt_a", "coding")).toBe(false);
    await store.upsertGrant({ user: "usr_a", agent: "agt_a", domains: ["coding"] });
    await store.revokeGrant("usr_a", "agt_a");
    expect(await store.hasActiveGrant("usr_a", "agt_a", "coding")).toBe(false);
  });

  it("the store exposes no update/delete path for decisions or outcomes", () => {
    const methods = Object.getOwnPropertyNames(Store.prototype);
    expect(methods.filter((m) => /^(update|delete|remove)/i.test(m))).toEqual(["deleteUser"]);
  });

  it("deleteUser removes everything, including calibration and audit rows", async () => {
    const d = await store.insertDecision(decision());
    await store.insertOutcome({ decision_id: d.id, outcome: "accepted", signal: "explicit" });
    await store.upsertGrant({ user: "usr_a", agent: "agt_a", domains: ["coding"] });
    await store.setDial("usr_a", "coding", "high");
    await db.query("INSERT INTO calibration (user_id, domain, question_type, params) VALUES ('usr_a','coding','noul','{}')");
    await db.query("INSERT INTO calibration (user_id, domain, question_type, params) VALUES ('*','coding','noul','{}')");
    await store.audit({ actor: "agt_a", action: "decide", user: "usr_a", ref: d.id });
    expect(await store.deleteUser("usr_a", "usr_a")).toBe(true);
    for (const t of ["decisions", "outcomes", "grants", "dials", "user_state", "lesson_candidates"]) {
      expect(await db.query(`SELECT 1 FROM ${t}`), t).toHaveLength(0);
    }
    expect(await db.query("SELECT 1 FROM calibration WHERE user_id = 'usr_a'")).toHaveLength(0);
    expect(await db.query("SELECT 1 FROM calibration WHERE user_id = '*'")).toHaveLength(1); // pooled prior survives
    expect(await db.query("SELECT 1 FROM audit_log WHERE user_id = 'usr_a'")).toHaveLength(0);
    const tomb = await db.query<{ ref_id: string }>("SELECT ref_id FROM audit_log WHERE action = 'delete'");
    expect(tomb[0]!.ref_id).toBe(sha256("usr_a"));
  });

  it("computes metrics", async () => {
    const a = await store.insertDecision(decision({ latency_ms: 100, cost_usd: 0.01 }));
    await store.insertDecision(decision({ latency_ms: 300, cost_usd: 0.03 }));
    await store.insertOutcome({ decision_id: a.id, outcome: "accepted", signal: "explicit" });
    const m = await store.metrics();
    expect(m.decisions).toBe(2);
    expect(m.p50_latency_ms).toBe(200);
    expect(m.cost_per_decision_usd).toBeCloseTo(0.02);
    expect(m.outcome_reporting_rate).toBe(0.5);
  });
});
