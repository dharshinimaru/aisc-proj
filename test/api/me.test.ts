import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOD_CHIPS } from "../../src/shared/decision.js";
import { sha256 } from "../../src/core/store/store.js";
import { AGENT_KEY, decideBody, grantAgent1, harness, noulOut, type Harness } from "./helpers.js";

let h: Harness;
const UK = "user-key-a";
beforeEach(async () => {
  h = await harness({ extractor: { extract: async () => ({ text: "likes x", stance: "supports" }) } });
  await grantAgent1(h);
});
afterEach(async () => h.db.close());

const decide = async (p: number, over: Record<string, unknown> = {}) => {
  h.engine.out = noulOut(p);
  return (await h.req("POST", "/v1/decide", AGENT_KEY, decideBody(over))).body;
};
const FORBIDDEN = /confidence|distribution|threshold|"raw"|calibrat|"p"\s*:|probab/i;

describe("/v1/me auth", () => {
  it("needs a user key; agent and admin keys do not work", async () => {
    for (const [m, p] of [["GET", "/v1/me/asks"], ["GET", "/v1/me/dials"], ["GET", "/v1/me/trust"], ["GET", "/v1/me/grants"], ["GET", "/v1/me/export"], ["DELETE", "/v1/me"]]) {
      expect((await h.req(m!, p!, null)).status, `${m} ${p}`).toBe(401);
      expect((await h.req(m!, p!, AGENT_KEY)).status, `${m} ${p} agent key`).toBe(401);
    }
  });
  it("stores user keys hashed", async () => {
    await h.store.createUserKey("usr_a", "raw-user-key");
    expect(await h.store.userByKey("raw-user-key")).toBe("usr_a");
    const [row] = await h.db.query<{ key_hash: string }>("SELECT key_hash FROM user_keys");
    expect(row!.key_hash).toBe(sha256("raw-user-key"));
  });
});

describe("GET /v1/me/asks", () => {
  it("returns only unanswered, shown asks with the contract shape and no probabilities", async () => {
    await h.store.setDial("usr_a", "coding", "high");
    h.engine.out = { raw: { pick: { type: "choice", distribution: { a: 0.6, b: 0.4 } } }, why: "You usually pick a.", engine_version: "fake-v1", cost_usd: 0 };
    const asked = (await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ questions: { pick: { type: "choice", options: ["a", "b"], instructions: "Which branch should I merge? email me at bob@example.com" } } }))).body;
    const acted = await decide(0.99);                               // acts → handled, not an ask
    await decide(0.5, { shadow: true });                            // shadow → never shown
    const answered = await decide(0.5);                             // will be answered
    await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: answered.decision_id, outcome: "rejected", signal: "explicit" });
    void acted;

    const r = await h.req("GET", "/v1/me/asks", UK);
    expect(r.status).toBe(200);
    expect(r.body.handled_count).toBe(1);
    expect(r.body.asks).toHaveLength(1);
    const a = r.body.asks[0];
    expect(a).toMatchObject({
      decision_id: asked.decision_id, domain: "coding", agent: { id: "agt_1", name: "One" }, why: "You usually pick a.",
      questions: [{ name: "pick", type: "choice", options: ["a", "b"] }],
    });
    expect(a.summary).toContain("Which branch");
    expect(a.summary).not.toContain("bob@example.com");
    expect(FORBIDDEN.test(JSON.stringify(r.body))).toBe(false);
  });

  it("never shows holdout asks, other users' asks, or asks before `since`", async () => {
    await h.store.setHoldout("usr_a", "coding", true);
    await decide(0.5);
    await h.store.setHoldout("usr_a", "coding", false);
    await h.store.upsertGrant({ user: "usr_b", agent: "agt_1", domains: ["coding"] });
    await decide(0.5, { user: "usr_b" });
    expect((await h.req("GET", "/v1/me/asks", UK)).body.asks).toHaveLength(0);
    await decide(0.5);
    expect((await h.req("GET", "/v1/me/asks", UK)).body.asks).toHaveLength(1);
    expect((await h.req("GET", `/v1/me/asks?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, UK)).body.asks).toHaveLength(0);
    expect((await h.req("GET", "/v1/me/asks?since=garbage", UK)).status).toBe(400);
  });
});

describe("dials", () => {
  it("lists granted domains at the default level, updates, validates, and drives decide", async () => {
    expect((await h.req("GET", "/v1/me/dials", UK)).body).toEqual({ dials: [{ domain: "coding", level: "low" }] });
    const put = await h.req("PUT", "/v1/me/dials", UK, { domain: "coding", level: "high" });
    expect(put.body).toEqual({ dials: [{ domain: "coding", level: "high" }] });
    expect((await decide(0.85)).action).toBe("act");
    await h.req("PUT", "/v1/me/dials", UK, { domain: "email", level: "off" });
    expect((await h.req("GET", "/v1/me/dials", UK)).body.dials).toEqual([{ domain: "coding", level: "high" }, { domain: "email", level: "off" }]);
    expect((await h.req("PUT", "/v1/me/dials", UK, { domain: "coding", level: "max" })).status).toBe(400);
    expect((await h.req("PUT", "/v1/me/dials", UK, { level: "low" })).status).toBe(400);
    expect(FORBIDDEN.test(JSON.stringify(put.body))).toBe(false);
  });
});

describe("GET /v1/me/trust", () => {
  it("counts acted vs asked for today and by week, excluding shadow and holdout", async () => {
    await h.store.setDial("usr_a", "coding", "high");
    await decide(0.99); await decide(0.99); await decide(0.5);
    await decide(0.99, { shadow: true });
    const r = await h.req("GET", "/v1/me/trust", UK);
    expect(r.body.today).toEqual({ acted: 2, asked: 1 });
    expect(r.body.weeks).toHaveLength(8);
    const last = r.body.weeks.at(-1);
    expect(last).toMatchObject({ acted: 2, asked: 1 });
    expect(last.week_start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(last.week_start).getUTCDay()).toBe(1); // Monday
    expect(Object.keys(r.body).sort()).toEqual(["today", "weeks"]);
  });
});

describe("grants", () => {
  it("lists with agent names and revokes in one tap; refuses granting here", async () => {
    const r = await h.req("GET", "/v1/me/grants", UK);
    expect(r.body.grants).toHaveLength(1);
    expect(r.body.grants[0]).toMatchObject({ user: "usr_a", agent: "agt_1", agent_name: "One", domains: ["coding"], revoked_at: null });
    expect((await h.req("POST", "/v1/me/grants", UK, { agent: "agt_2", domains: ["coding"] })).status).toBe(400);
    const rev = await h.req("POST", "/v1/me/grants", UK, { agent: "agt_1", domains: [], revoke: true });
    expect(rev.status).toBe(200);
    expect(rev.body.grants[0].revoked_at).toBeTruthy();
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status).toBe(403);
    expect((await h.req("POST", "/v1/me/grants", UK, { agent: "agt_2", revoke: true })).status).toBe(404);
  });
});

describe("POST /v1/me/outcomes", () => {
  it("records a swipe as an explicit outcome, with a chip as the note, and calibrates", async () => {
    const d = await decide(0.5);
    const r = await h.req("POST", "/v1/me/outcomes", UK, { decision_id: d.decision_id, outcome: "rejected", note: NOD_CHIPS[0], signal: "implicit" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, applied: true });
    const outs = await h.store.listOutcomesForDecision(d.decision_id);
    expect(outs[0]).toMatchObject({ outcome: "rejected", signal: "explicit", note: "cheaper" }); // signal forced
    expect(h.observed).toHaveLength(1);
    expect((await h.req("GET", "/v1/me/asks", UK)).body.asks).toHaveLength(0); // answered → gone from the deck
  });
  it("is 404 for another user's decision and 400 for bad input", async () => {
    await h.store.upsertGrant({ user: "usr_b", agent: "agt_1", domains: ["coding"] });
    const other = await decide(0.5, { user: "usr_b" });
    expect((await h.req("POST", "/v1/me/outcomes", UK, { decision_id: other.decision_id, outcome: "accepted" })).status).toBe(404);
    expect((await h.req("POST", "/v1/me/outcomes", UK, { decision_id: other.decision_id, outcome: "nope" })).status).toBe(400);
    expect(await h.db.query("SELECT 1 FROM outcomes")).toHaveLength(0);
  });
});

describe("export and delete", () => {
  it("GET /me/export is the full export; DELETE /me wipes everything including the user key", async () => {
    await h.store.createUserKey("usr_a", "real-user-key");
    const d = await decide(0.5);
    await h.req("POST", "/v1/me/outcomes", UK, { decision_id: d.decision_id, outcome: "accepted" });
    const ex = await h.req("GET", "/v1/me/export", UK);
    expect(Object.keys(ex.body).sort()).toEqual(["calibration", "decisions", "exported_at", "grants", "outcomes", "state", "user"]);
    expect(ex.body.decisions).toHaveLength(1);
    expect(ex.body.outcomes).toHaveLength(1);
    expect(await h.req("DELETE", "/v1/me", UK)).toMatchObject({ status: 200, body: { ok: true, deleted: true } });
    for (const t of ["decisions", "outcomes", "grants", "dials", "user_keys"]) {
      expect(await h.db.query(`SELECT 1 FROM ${t} WHERE ${t === "outcomes" ? "true" : t === "users" ? "id" : "user_id"}${t === "outcomes" ? "" : " = 'usr_a'"}`), t).toHaveLength(0);
    }
    expect(await h.store.userByKey("real-user-key")).toBeNull();
  });
});
