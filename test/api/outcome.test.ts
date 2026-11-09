import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_KEY, decideBody, grantAgent1, harness, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => { h = await harness({ extractor: { extract: async () => ({ text: "likes merging", stance: "supports" }) } }); await grantAgent1(h); });
afterEach(async () => h.db.close());

const decide = async (body = decideBody()) => (await h.req("POST", "/v1/decide", AGENT_KEY, body)).body.decision_id as string;

describe("POST /v1/report_outcome", () => {
  it("records the outcome, calibrates, learns, and audits", async () => {
    const id = await decide();
    const r = await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "explicit" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, applied: true });
    expect(r.body.outcome_id).toMatch(/^out_/);
    expect(h.observed).toHaveLength(1);
    expect((h.observed[0] as any[])[2]).toBe(true); // noul + accepted → yes
    expect(await h.db.query("SELECT 1 FROM lesson_candidates")).toHaveLength(1);
    expect((await h.store.listAudit("usr_a")).map((a) => a.action)).toContain("report_outcome");
  });

  it("uses finals for per-question truth and keeps every outcome (append-only)", async () => {
    const id = await decide();
    await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "implicit" });
    await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "returned", finals: { ok: false }, signal: "explicit" });
    expect(await h.store.listOutcomesForDecision(id)).toHaveLength(2);
    expect((h.observed[1] as any[])[2]).toBe(false);
  });

  it("is 404 for unknown decisions and for another agent's decisions", async () => {
    const id = await decide();
    expect((await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: "dec_nope", outcome: "accepted", signal: "explicit" })).status).toBe(404);
    expect((await h.req("POST", "/v1/report_outcome", "agent-key-2", { decision_id: id, outcome: "accepted", signal: "explicit" })).status).toBe(404);
  });

  it("is 403 once the grant is revoked", async () => {
    const id = await decide();
    await h.store.revokeGrant("usr_a", "agt_1");
    expect((await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "explicit" })).status).toBe(403);
    expect(await h.db.query("SELECT 1 FROM outcomes")).toHaveLength(0);
  });

  it("validates input and requires auth", async () => {
    const id = await decide();
    expect((await h.req("POST", "/v1/report_outcome", null, { decision_id: id, outcome: "accepted", signal: "explicit" })).status).toBe(401);
    expect((await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "meh", signal: "explicit" })).status).toBe(400);
    expect((await h.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: id, outcome: "accepted", signal: "?" })).status).toBe(400);
  });
});
