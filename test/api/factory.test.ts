import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("PERSONIFY_ENGINE=local starts without an Anthropic key and decides through the local server", async () => {
    const seen: unknown[] = [];
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ path: req.url, body: JSON.parse(body) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ answers: { ok: { yes: 0.7 } }, engine_version: "qwen-test" }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const { app, store, db } = await createAppFromEnv({ PERSONIFY_ENGINE: "local", PERSONIFY_LOCAL_ENGINE_URL: `http://127.0.0.1:${port}` } as NodeJS.ProcessEnv);
      const agent = await store.createAgent({ owner: "o", name: "n", apiKey: "agk" });
      await store.upsertGrant({ user: "usr_x", agent, domains: ["*"] });
      const r = await app.request("/v1/decide", { method: "POST", headers: { authorization: "Bearer agk", "content-type": "application/json" },
        body: JSON.stringify({ user: "usr_x", agent, domain: "approvals", state: { tool: "Bash", input: "npm test" }, questions: { ok: { type: "noul", instructions: "go?" } } }) });
      const d = await r.json() as any;
      expect(r.status).toBe(200);
      expect(d.engine_version).toBe("local-v1:qwen-test");
      expect(seen).toHaveLength(1);
      expect((seen[0] as any).path).toBe("/v1/score");
      expect((await app.request("/v1/report_outcome", { method: "POST", headers: { authorization: "Bearer agk", "content-type": "application/json" },
        body: JSON.stringify({ decision_id: d.decision_id, outcome: "accepted", signal: "explicit" }) })).status).toBe(200);
      await db.close();
    } finally {
      srv.close();
    }
  });

  it("refuses an unknown engine, a frontier engine without a key, and a remote local-engine url", async () => {
    await expect(createAppFromEnv({ PERSONIFY_ENGINE: "gpt" } as NodeJS.ProcessEnv)).rejects.toThrow(/PERSONIFY_ENGINE/);
    await expect(createAppFromEnv({} as NodeJS.ProcessEnv)).rejects.toThrow(/ANTHROPIC_API_KEY/);
    await expect(createAppFromEnv({ PERSONIFY_ENGINE: "local", PERSONIFY_LOCAL_ENGINE_URL: "https://example.com" } as NodeJS.ProcessEnv)).rejects.toThrow(/loopback/);
  });

  it("creates missing parent directories for a persisted PGlite dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "pf-"));
    try {
      const { db } = await createAppFromEnv({ PERSONIFY_PGLITE_DIR: join(root, "a", "b", "dev-pglite") } as NodeJS.ProcessEnv, { llm });
      await db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
