/**
 * `npm run bench:decide -- [N]` — N real decides (default 30) through the API against the real model, on in-memory PGlite.
 * Spends real money (Haiku: a fraction of a cent per call). Reports server-side p50/p99 from /v1/metrics, client wall time,
 * cost, and prompt-cache usage.
 */
import { createAnthropicEngineLlm } from "../core/engine/llm.js";
import { createAppFromEnv } from "./factory.js";

const N = Number(process.argv[2] ?? 30);
const real = createAnthropicEngineLlm();
const usage: { call: number; ms: number; read: number; write: number; input: number; output: number }[] = [];
const llm = {
  async complete(a: Parameters<typeof real.complete>[0]) {
    const t = performance.now();
    const r = await real.complete(a);
    usage.push({ call: usage.length + 1, ms: Math.round(performance.now() - t), read: r.cacheReadTokens ?? 0, write: r.cacheWriteTokens ?? 0, input: r.inputTokens, output: r.outputTokens });
    return r;
  },
};

const env = { ADMIN_API_KEY: "bench-admin" } as NodeJS.ProcessEnv;
const { app, store, db } = await createAppFromEnv(env, { llm });
const agent = await store.createAgent({ owner: "bench", name: "bench", apiKey: "bench-agent" });
await store.upsertGrant({ user: "usr_bench", agent, domains: ["coding", "travel", "email"] });

const scenarios = (i: number) => [
  { domain: "coding", state: { repo: `acme/app-${i}`, pr: 100 + i, files_changed: 3 + (i % 9), touches_billing: false },
    questions: { merge: { type: "noul", instructions: "Will the user approve merging this small PR?" } } },
  { domain: "coding", state: { repo: `acme/api-${i}`, pr: 200 + i, ci: "green" },
    questions: { merge: { type: "noul", instructions: "Will the user approve this merge?" }, strategy: { type: "choice", options: ["squash", "merge", "rebase"], instructions: "Which merge strategy will the user pick?" } } },
  { domain: "travel", state: { route: "SFO-JFK", date_offset_days: 10 + i, fares: [219, 254, 301] },
    questions: { seat: { type: "choice", options: ["aisle", "window", "middle"], instructions: "Which seat will the user choose?" }, nonstop: { type: "noul", instructions: "Will the user insist on a nonstop flight?" } } },
  { domain: "email", state: { thread: `t-${i}`, from_role: "recruiter", age_hours: i },
    questions: { reply_now: { type: "noul", instructions: "Will the user want to reply today?" }, urgency: { type: "score", min: 1, max: 5, instructions: "How urgent will the user rate this email?" } } },
];

const wall: number[] = [];
let ok = 0;
for (let i = 0; i < N; i++) {
  const s = scenarios(i)[i % 4]!;
  const t = performance.now();
  const res = await app.request("/v1/decide", {
    method: "POST",
    headers: { authorization: "Bearer bench-agent", "content-type": "application/json" },
    body: JSON.stringify({ user: "usr_bench", agent, ...s }),
  });
  wall.push(Math.round(performance.now() - t));
  if (res.status === 200) ok++;
  else console.error(`call ${i + 1}: HTTP ${res.status}`);
}

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); const r = (s.length - 1) * p; const lo = Math.floor(r); return Math.round(s[lo]! + (s[Math.min(lo + 1, s.length - 1)]! - s[lo]!) * (r - lo)); };
const m = await (await app.request("/v1/metrics", { headers: { authorization: "Bearer bench-admin" } })).json() as Record<string, number>;
const warm = wall.slice(1);
console.log(JSON.stringify({
  requested: N, succeeded: ok,
  server_latency_ms: { p50: m.p50_latency_ms, p99: m.p99_latency_ms },
  client_wall_ms: { p50: pct(wall, 0.5), p99: pct(wall, 0.99), min: Math.min(...wall), max: Math.max(...wall), p50_excluding_first: pct(warm, 0.5) },
  cost_per_decision_usd: m.cost_per_decision_usd, total_cost_usd: m.total_cost_usd,
  cache: { calls_with_read: usage.filter((u) => u.read > 0).length, calls_with_write: usage.filter((u) => u.write > 0).length, first_call: usage[0], last_call: usage.at(-1) },
  by_cache_state_ms: { cache_write_calls: usage.filter((u) => u.write > 0).map((u) => u.ms), read_p50: pct(usage.filter((u) => u.read > 0 && u.write === 0).map((u) => u.ms), 0.5) },
  avg_tokens: { uncached_input: Math.round(usage.reduce((a, u) => a + u.input, 0) / usage.length), output: Math.round(usage.reduce((a, u) => a + u.output, 0) / usage.length) },
}, null, 2));
await db.close();
