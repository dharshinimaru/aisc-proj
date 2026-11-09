import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "../../src/api/ratelimit.js";
import { AGENT_KEY, decideBody, grantAgent1, harness, noulOut, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => { h = await harness(); });
afterEach(async () => h.db.close());

describe("POST /v1/decide", () => {
  it("requires a valid agent key", async () => {
    expect((await h.req("POST", "/v1/decide", null, decideBody())).status).toBe(401);
    expect((await h.req("POST", "/v1/decide", "nope", decideBody())).status).toBe(401);
  });

  it("denies without a grant, for another domain, when expired, and after revoke", async () => {
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).body.error).toBe("grant_required");
    await grantAgent1(h);
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ domain: "travel" }))).status).toBe(403);
    await grantAgent1(h, { expires_at: "2020-01-01T00:00:00Z" });
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status).toBe(403);
    await grantAgent1(h);
    await h.store.revokeGrant("usr_a", "agt_1");
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status).toBe(403);
    expect(h.calls).toHaveLength(0); // the engine is never reached
    const audit = await h.store.listAudit("usr_a");
    expect(audit.filter((a) => a.action === "decide")).toHaveLength(4);
  });

  it("rejects a body whose agent does not match the key", async () => {
    await grantAgent1(h);
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ agent: "agt_2" }))).status).toBe(403);
  });

  it("acts when confidence clears the dial threshold, asks otherwise, interrupts when urgent", async () => {
    await grantAgent1(h);
    await h.store.setDial("usr_a", "coding", "high"); // 0.8
    h.engine.out = noulOut(0.85);
    let r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ action: "act", threshold: 0.8, shadow: false, engine_version: "fake-v1", why: "Because." });
    expect(r.body.answers.ok.value).toBe(0.85);
    expect(typeof r.body.latency_ms).toBe("number");
    await h.store.setDial("usr_a", "coding", "medium"); // 0.9
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).body.action).toBe("ask");
    r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ state: { urgent: true } }));
    expect(r.body.action).toBe("interrupt");
  });

  it("never acts when the dial is off, and reports a finite threshold", async () => {
    await grantAgent1(h);
    await h.store.setDial("usr_a", "coding", "off");
    h.engine.out = noulOut(1);
    const r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    expect(r.body.action).toBe("ask");
    expect(Number.isFinite(r.body.threshold)).toBe(true);
  });

  it("shadow: logs but never acts", async () => {
    await grantAgent1(h);
    await h.store.setDial("usr_a", "coding", "high");
    const r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ shadow: true }));
    expect(r.body).toMatchObject({ action: "ask", shadow: true });
    const [row] = await h.db.query<{ shadow: boolean; action: string }>("SELECT shadow, action FROM decisions");
    expect(row).toEqual({ shadow: true, action: "ask" });
  });

  it("holdout: logged and scored, answers withheld, never acts", async () => {
    await grantAgent1(h);
    await h.store.setDial("usr_a", "coding", "high");
    await h.store.setHoldout("usr_a", "coding", true);
    const r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    expect(r.body).toMatchObject({ action: "ask", shadow: true, answers: {}, why: "" });
    const [row] = await h.db.query<{ holdout: boolean; answers: object }>("SELECT holdout, answers FROM decisions");
    expect(row!.holdout).toBe(true);
    expect(Object.keys(row!.answers)).toEqual(["ok"]); // still scored internally
  });

  it("stores a redacted digest only: no raw state, no context", async () => {
    await grantAgent1(h);
    await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ state: { secret_thing: "hunter2-very-private" }, context: "my diary: dear-diary-text" }));
    const dump = JSON.stringify(await h.db.query("SELECT * FROM decisions")) + JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    expect(dump).not.toContain("hunter2");
    expect(dump).not.toContain("dear-diary");
    expect(h.calls[0]!.context).toContain("dear-diary"); // but the engine did receive it
  });

  it("persists latency, cost and an audit entry", async () => {
    await grantAgent1(h);
    const r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    const [row] = await h.db.query<{ cost_usd: number; latency_ms: number; calibration_version: string }>("SELECT cost_usd, latency_ms, calibration_version FROM decisions");
    expect(row).toMatchObject({ cost_usd: 0.002, calibration_version: "identity-v0" });
    expect(row!.latency_ms).toBe(r.body.latency_ms);
    expect((await h.store.listAudit("usr_a")).at(-1)).toMatchObject({ actor: "agt_1", action: "decide", ref: r.body.decision_id });
  });

  it("maps refusals to 422 and engine failures to 502", async () => {
    await grantAgent1(h);
    const { EngineRefusalError } = await import("../../src/core/engine/refusal.js");
    h.engine.out = () => { throw new EngineRefusalError("protected_attribute", "no"); };
    const r = await h.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    expect(r.status).toBe(422);
    expect(r.body.reason).toBe("protected_attribute");
    h.engine.out = () => { throw new Error("boom"); };
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status).toBe(502);
    expect(await h.db.query("SELECT 1 FROM decisions")).toHaveLength(0);
  });

  it("validates input", async () => {
    await grantAgent1(h);
    for (const bad of [
      decideBody({ questions: {} }),
      decideBody({ questions: { q: { type: "choice", options: ["a"], instructions: "x" } } }),
      decideBody({ state: "x" }),
      decideBody({ domain: "bad domain!" }),
    ]) expect((await h.req("POST", "/v1/decide", AGENT_KEY, bad)).status).toBe(400);
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, "{not json")).status).toBe(400);
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`q${i}`, { type: "noul", instructions: "x" }]));
    expect((await h.req("POST", "/v1/decide", AGENT_KEY, decideBody({ questions: many }))).status).toBe(400);
  });

  it("rate limits per agent", async () => {
    const h2 = await (await import("./helpers.js")).harness({ limiter: new TokenBucketLimiter(2, 0.001) });
    await h2.store.upsertGrant({ user: "usr_a", agent: "agt_1", domains: ["coding"] });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await h2.req("POST", "/v1/decide", AGENT_KEY, decideBody())).status);
    const third = await h2.req("POST", "/v1/decide", AGENT_KEY, decideBody());
    expect(codes).toEqual([200, 200, 429]);
    expect(third.headers.get("retry-after")).toBeTruthy();
    // another agent is unaffected
    expect((await h2.req("POST", "/v1/decide", "agent-key-2", decideBody({ agent: "agt_2" }))).status).toBe(403); // reaches grant check, not 429
    await h2.db.close();
  });
});

describe("TokenBucketLimiter", () => {
  it("refills over time", async () => {
    let t = 0;
    const l = new TokenBucketLimiter(1, 1, () => t);
    expect((await l.take("k")).ok).toBe(true);
    expect((await l.take("k")).ok).toBe(false);
    t = 1000;
    expect((await l.take("k")).ok).toBe(true);
  });
});

describe("why and stored rows never echo caller state/context", () => {
  it("unique tokens in state and context appear in neither the response nor any stored row", async () => {
    const { FrontierEngine } = await import("../../src/core/engine/frontier.js");
    const T = ["TOK_STATE_a1f9c3", "TOK_NESTED_b72e04", "TOK_CTX_c8d115"];
    const llm = { complete: async () => ({ text: JSON.stringify({ answers: { ok: { yes: 0.6 } }, why: `says ${T[0]} ${T[2]}` }), inputTokens: 10, outputTokens: 5 }) };
    const h2 = await (await import("./helpers.js")).harness({ engine: new FrontierEngine({ llm }) });
    await h2.store.upsertGrant({ user: "usr_a", agent: "agt_1", domains: ["coding"] });
    const r = await h2.req("POST", "/v1/decide", AGENT_KEY, decideBody({ state: { note: T[0], deep: { x: T[1] } }, context: `diary ${T[2]}` }));
    expect(r.status).toBe(200);
    expect(r.body.why).toBe("Based on your past decisions in coding.");
    await h2.req("POST", "/v1/report_outcome", AGENT_KEY, { decision_id: r.body.decision_id, outcome: "accepted", signal: "explicit" });
    const tables = ["decisions", "outcomes", "audit_log", "user_state", "lesson_candidates", "calibration"];
    const dump = JSON.stringify(r.body) + JSON.stringify(await Promise.all(tables.map((t) => h2.db.query(`SELECT * FROM ${t}`))));
    for (const t of T) expect(dump, t).not.toContain(t);
    await h2.db.close();
  });
});
