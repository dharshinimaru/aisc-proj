import { describe, expect, it } from "vitest";
import { Personify, PersonifyError, type FetchLike } from "../../src/sdk/index.js";
import type { DecideRequest, DecideResponse } from "../../src/shared/decision.js";

const REQ: DecideRequest = {
  user: "usr_1",
  agent: "agt_1",
  domain: "coding",
  state: { tool: "Bash" },
  questions: { ok: { type: "noul", instructions: "approve?" } },
  shadow: true,
};
const RES: DecideResponse = {
  decision_id: "dec_1",
  answers: { ok: { value: 0.9 } },
  action: "act",
  threshold: 0.9,
  why: "ok",
  latency_ms: 5,
  engine_version: "v0",
  shadow: true,
};
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

function client(fetch: FetchLike, extra: Partial<ConstructorParameters<typeof Personify>[0]> = {}) {
  return new Personify({ apiKey: "pk_secret", baseUrl: "https://api.test/", retryDelayMs: 0, fetch, ...extra });
}

describe("Personify SDK", () => {
  it("decide posts to /v1/decide with bearer auth", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const p = client(async (url, init) => (calls.push({ url, init }), json(RES)));
    expect(await p.decide(REQ)).toEqual(RES);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.test/v1/decide");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer pk_secret");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(REQ);
  });

  it("reportOutcome, grants, meGrants and export hit Track B's real paths", async () => {
    const urls: string[] = [];
    const grant = { user: "usr_1", agent: "agt_1", domains: ["coding"], expires_at: null, created_at: "t", revoked_at: null };
    const p = client(async (url) => {
      urls.push(url);
      if (url.endsWith("/v1/report_outcome")) return json({ ok: true, outcome_id: "out_1", applied: true });
      if (url.endsWith("/v1/profile/usr_1/grants")) return json([grant]);
      if (url.endsWith("/v1/me/grants")) return json({ grants: [{ ...grant, agent_name: "dev" }] });
      return json({ user: "usr/1" });
    });
    expect((await p.reportOutcome({ decision_id: "dec_1", outcome: "accepted", signal: "implicit" })).applied).toBe(true);
    expect(await p.grants("usr_1")).toEqual([grant]);
    expect(await p.meGrants()).toEqual([{ ...grant, agent_name: "dev" }]);
    await p.export("usr/1");
    expect(urls).toEqual([
      "https://api.test/v1/report_outcome",
      "https://api.test/v1/profile/usr_1/grants",
      "https://api.test/v1/me/grants",
      "https://api.test/v1/profile/usr%2F1/export",
    ]);
  });

  it("meGrants rejects a malformed body", async () => {
    await expect(client(async () => json({ nope: 1 })).meGrants()).rejects.toThrow(/unexpected/);
  });

  it("retries exactly once on 503 then succeeds", async () => {
    let n = 0;
    const p = client(async () => (++n === 1 ? json({}, 503) : json(RES)));
    expect((await p.decide(REQ)).decision_id).toBe("dec_1");
    expect(n).toBe(2);
  });

  it("gives up after one retry", async () => {
    let n = 0;
    const p = client(async () => (n++, json({}, 500 + 2)));
    await expect(p.decide(REQ)).rejects.toMatchObject({ status: 502 });
    expect(n).toBe(2);
  });

  it("retries on network errors but not on 4xx", async () => {
    let n = 0;
    const net = client(async () => {
      n++;
      throw new TypeError("fetch failed");
    });
    await expect(net.decide(REQ)).rejects.toBeInstanceOf(PersonifyError);
    expect(n).toBe(2);
    n = 0;
    const bad = client(async () => (n++, json({ error: "nope" }, 401)));
    await expect(bad.decide(REQ)).rejects.toMatchObject({ status: 401, retryable: false });
    expect(n).toBe(1);
  });

  it("times out a hung request", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)));
    const p = client(hang, { timeoutMs: 20 });
    const t0 = Date.now();
    await expect(p.decide(REQ)).rejects.toThrow(/timeout/);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("decideOrDefault fails open on every kind of error", async () => {
    const fallback = { action: "ask" } as const;
    const cases: FetchLike[] = [
      async () => json({}, 500),
      async () => json({}, 401),
      async () => {
        throw new Error("boom");
      },
      async () => new Response("not json", { status: 200 }),
      async () => json({ unexpected: true }),
    ];
    for (const f of cases) expect(await client(f).decideOrDefault(REQ, fallback)).toBe(fallback);
    expect(await client(async () => json(RES)).decideOrDefault(REQ, fallback)).toEqual(RES);
  });

  it("never leaks the api key or bodies into errors", async () => {
    const p = client(async () => new Response("echo pk_secret and state", { status: 400 }));
    const err = await p.decide(REQ).catch((e: unknown) => e as Error);
    expect(String((err as Error).message)).not.toContain("pk_secret");
    expect(String((err as Error).message)).not.toContain("state");
  });

  it("requires apiKey and baseUrl", () => {
    expect(() => new Personify({ apiKey: "", baseUrl: "x" })).toThrow(PersonifyError);
    expect(() => new Personify({ apiKey: "k", baseUrl: "" })).toThrow(PersonifyError);
  });
});
