import { describe, expect, it } from "vitest";
import { createAppFromEnv } from "../../src/api/factory.js";
import { sha256 } from "../../src/core/store/store.js";

const llm = { complete: async () => ({ text: JSON.stringify({ answers: { ok: { yes: 0.9 } }, why: "w" }), inputTokens: 100, outputTokens: 20 }) };

describe("createAppFromEnv", () => {
  it("runs end to end on PGlite: migrate, mint keys, grant, decide, report, metrics", async () => {
    const { app, store, db } = await createAppFromEnv({ ADMIN_API_KEY: "adm" } as NodeJS.ProcessEnv, { llm });
    const agent = await store.createAgent({ owner: "o", name: "n", apiKey: "agk" });
    await store.createUserKey("usr_x", "usk");
    const call = async (m: string, p: string, k: string, b?: unknown) => {
      const r = await app.request(p, { method: m, headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, ...(b ? { body: JSON.stringify(b) } : {}) });
      return { status: r.status, body: await r.json() as any };
    };
    expect((await call("POST", "/v1/profile/usr_x/grants", "usk", { agent, domains: ["coding"] })).status).toBe(200);
    const d = await call("POST", "/v1/decide", "agk", { user: "usr_x", agent, domain: "coding", state: {}, questions: { ok: { type: "noul", instructions: "go?" } } });
    expect(d.status).toBe(200);
    expect(d.body.engine_version).toBe("frontier-claude-haiku-5-5-v1");
    expect(d.body.answers.ok.value).toBeCloseTo(0.9);
    expect((await call("POST", "/v1/report_outcome", "agk", { decision_id: d.body.decision_id, outcome: "accepted", signal: "explicit" })).body.ok).toBe(true);
    expect((await call("GET", "/v1/metrics", "adm")).body.decisions).toBe(1);
    expect((await app.request("/healthz")).status).toBe(200);
    expect(sha256("adm")).toHaveLength(64);
    await db.close();
  });

  it("disables /v1/metrics without ADMIN_API_KEY", async () => {
    const { app, db } = await createAppFromEnv({} as NodeJS.ProcessEnv, { llm });
    expect((await app.request("/v1/metrics", { headers: { authorization: "Bearer anything" } })).status).toBe(401);
    await db.close();
  });
});
