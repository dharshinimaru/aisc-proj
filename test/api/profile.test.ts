import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_KEY, AGENT_KEY, decideBody, grantAgent1, harness, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => { h = await harness({ extractor: { extract: async () => ({ text: "likes x", stance: "supports" }) } }); });
afterEach(async () => h.db.close());

describe("grants", () => {
  it("lists, grants, revokes, with audit; and gates by user key", async () => {
    expect((await h.req("GET", "/v1/profile/usr_a/grants", null)).status).toBe(401);
    expect((await h.req("GET", "/v1/profile/usr_a/grants", "user-key-b")).status).toBe(403);
    const g = await h.req("POST", "/v1/profile/usr_a/grants", "user-key-a", { agent: "agt_1", domains: ["coding", "email"], expires_at: "2099-01-01T00:00:00Z" });
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ user: "usr_a", agent: "agt_1", domains: ["coding", "email"], revoked_at: null });
    expect((await h.req("GET", "/v1/profile/usr_a/grants", "user-key-a")).body).toHaveLength(1);
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status).toBe(200);
    const r = await h.req("POST", "/v1/profile/usr_a/grants", "user-key-a", { agent: "agt_1", revoke: true });
    expect(r.body.revoked_at).toBeTruthy();
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status).toBe(403);
    expect((await h.store.listAudit("usr_a")).map((a) => a.action)).toEqual(expect.arrayContaining(["grant", "revoke"]));
  });

  it("rejects unknown agents, bad domains and revoking nothing; agents cannot grant themselves", async () => {
    expect((await h.req("POST", "/v1/profile/usr_a/grants", "user-key-a", { agent: "agt_zzz", domains: ["x"] })).status).toBe(404);
    expect((await h.req("POST", "/v1/profile/usr_a/grants", "user-key-a", { agent: "agt_1", domains: [] })).status).toBe(400);
    expect((await h.req("POST", "/v1/profile/usr_a/grants", "user-key-a", { agent: "agt_1", domains: ["x"], expires_at: "soon" })).status).toBe(400);
    expect((await h.req("POST", "/v1/profile/usr_a/grants", "user-key-a", { agent: "agt_1", revoke: true })).status).toBe(404);
    expect((await h.req("POST", "/v1/profile/usr_a/grants", AGENT_KEY, { agent: "agt_1", domains: ["x"] })).status).toBe(401);
  });
});

describe("export and delete", () => {
  it("export contains grants, state, calibration, decisions and outcomes — and only for that user", async () => {
    await grantAgent1(h);
    await h.store.upsertGrant({ user: "usr_b", agent: "agt_1", domains: ["coding"] });
    const id = (await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).body.decision_id;
    await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ user: "usr_b" }));
    await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "explicit" });
    await h.db.query("INSERT INTO user_state (user_id, domain, snapshot) VALUES ('usr_a','coding',$1::jsonb)", [JSON.stringify({ user: "usr_a", domain: "coding", preferences: [], recent_decision_ids: [], stated_goals: [], updated_at: "x" })]);
    await h.db.query("INSERT INTO calibration (user_id, domain, question_type, params) VALUES ('usr_a','coding','noul',$1::jsonb)", [JSON.stringify({ user: "usr_a", n_outcomes: 1 })]);
    await h.db.query("INSERT INTO calibration (user_id, domain, question_type, params) VALUES ('usr_b','coding','noul','{}')");

    expect((await h.req("GET", "/v1/profile/usr_a/export", "user-key-b")).status).toBe(403);
    const r = await h.req("GET", "/v1/profile/usr_a/export", "user-key-a");
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["calibration", "decisions", "exported_at", "grants", "outcomes", "state", "user"]);
    expect(r.body.user).toBe("usr_a");
    expect(r.body.grants).toHaveLength(1);
    expect(r.body.state).toHaveLength(1);
    expect(r.body.calibration).toHaveLength(1);
    expect(r.body.decisions).toHaveLength(1);
    expect(r.body.decisions[0]).toMatchObject({ id, user: "usr_a", raw: { ok: { type: "noul" } }, answers: { ok: {} } });
    expect(r.body.outcomes).toHaveLength(1);
    expect(JSON.stringify(r.body)).not.toContain("usr_b");
    expect((await h.store.listAudit("usr_a")).map((a) => a.action)).toContain("export");
  });

  it("delete removes everything for the user and nothing for others", async () => {
    await grantAgent1(h);
    await h.store.upsertGrant({ user: "usr_b", agent: "agt_1", domains: ["coding"] });
    for (const user of ["usr_a", "usr_b"]) {
      const id = (await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ user }))).body.decision_id;
      await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "explicit" });
      await h.store.setDial(user, "coding", "high");
      await h.db.query("INSERT INTO user_state (user_id, domain, snapshot) VALUES ($1,'coding','{}')", [user]);
      await h.db.query("INSERT INTO calibration (user_id, domain, question_type, params) VALUES ($1,'coding','noul','{}')", [user]);
    }
    expect((await h.req("DELETE", "/v1/profile/usr_a", "user-key-b")).status).toBe(403);
    const r = await h.req("DELETE", "/v1/profile/usr_a", "user-key-a");
    expect(r.body).toEqual({ ok: true, deleted: true });

    const tables: [string, string][] = [
      ["users", "id"], ["grants", "user_id"], ["dials", "user_id"], ["decisions", "user_id"], ["user_state", "user_id"],
      ["lesson_candidates", "user_id"], ["calibration", "user_id"], ["audit_log", "user_id"],
    ];
    for (const [t, col] of tables) expect(await h.db.query(`SELECT 1 FROM ${t} WHERE ${col} = 'usr_a'`), t).toHaveLength(0);
    expect(await h.db.query("SELECT 1 FROM outcomes o WHERE NOT EXISTS (SELECT 1 FROM decisions d WHERE d.id = o.decision_id)")).toHaveLength(0);
    // usr_b untouched
    expect(await h.db.query("SELECT 1 FROM decisions WHERE user_id = 'usr_b'")).toHaveLength(1);
    expect(await h.db.query("SELECT 1 FROM outcomes")).toHaveLength(1);
    expect(await h.db.query("SELECT 1 FROM calibration WHERE user_id = 'usr_b'")).toHaveLength(1);
    // no residue of the deleted id anywhere (audit tombstone holds only a hash)
    const dump = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    expect(dump).not.toContain('"usr_a"');
  });
});

describe("GET /v1/metrics", () => {
  it("is admin-only and reports latency, cost and outcome rate", async () => {
    await grantAgent1(h);
    const id = (await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).body.decision_id;
    await h.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "explicit" });
    expect((await h.req("GET", "/v1/metrics", null)).status).toBe(401);
    expect((await h.req("GET", "/v1/metrics", AGENT_KEY)).status).toBe(401);
    expect((await h.req("GET", "/v1/metrics", "user-key-a")).status).toBe(401);
    const r = await h.req("GET", "/v1/metrics", ADMIN_KEY);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ decisions: 2, outcome_reporting_rate: 0.5 });
    expect(r.body.cost_per_decision_usd).toBeCloseTo(0.002);
    expect(r.body.p50_latency_ms).not.toBeNull();
    expect(r.body.p99_latency_ms).not.toBeNull();
  });
});
