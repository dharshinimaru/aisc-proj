/**
 * Seeds a FRESH PGlite directory with deterministic data through the real Store, for the live e2e run.
 * Run it BEFORE `npm run dev:api` on the same dir (PGlite allows one process at a time); dev:api then
 * finds agents present and skips its own seeding. Never touches Neon. Usage:
 *   tsx web/e2e/seed-api.ts <pglite-dir> <user-key>
 * The same user key is used to sign in to Nod and as the bearer token Nod sends to the API.
 */
import { createDbFromEnv } from "../../src/core/store/db.js";
import { migrate } from "../../src/core/store/migrate.js";
import { Store } from "../../src/core/store/store.js";
import type { Question } from "../../src/shared/decision.js";

const [dir, userKey] = process.argv.slice(2);
if (!dir || !userKey) throw new Error("usage: seed-api.ts <pglite-dir> <user-key>");

const env = { ...process.env } as NodeJS.ProcessEnv;
delete env.DATABASE_URL;
env.PERSONIFY_PGLITE_DIR = dir;
const db = await createDbFromEnv(env);
await migrate(db);
const store = new Store(db);

const USER = "usr_e2e";
await store.ensureUser(USER);
await store.createUserKey(USER, userKey);

const agents = {
  code: await store.createAgent({ id: "agt_claude_code", owner: "e2e", name: "Claude Code", apiKey: "agk_e2e_code" }),
  travel: await store.createAgent({ id: "agt_travel", owner: "e2e", name: "Travel agent", apiKey: "agk_e2e_travel" }),
  inbox: await store.createAgent({ id: "agt_inbox", owner: "e2e", name: "Inbox agent", apiKey: "agk_e2e_inbox" }),
};
await store.upsertGrant({ user: USER, agent: agents.code, domains: ["coding"] });
await store.upsertGrant({ user: USER, agent: agents.travel, domains: ["travel", "payments"] });
await store.upsertGrant({ user: USER, agent: agents.inbox, domains: ["email"] });
await store.setDial(USER, "coding", "medium");
await store.setDial(USER, "payments", "off");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function decision(agent: string, domain: string, action: "ask" | "act", instructions: string, why: string) {
  const q: Question = { type: "noul", instructions };
  await store.insertDecision({
    user: USER, agent, domain, state_digest: { __why: why }, questions: { go: q },
    raw: { go: { type: "noul", p: 0.6 } }, answers: { go: { value: 0.6 } }, action,
    threshold: 0.95, engine_version: "e2e-seed", calibration_version: "e2e-seed",
    shadow: false, holdout: false, latency_ms: 5, cost_usd: 0,
  });
  await sleep(25); // distinct timestamps, so "newest first" is deterministic
}
// 17 things agents did without asking, then 4 asks (inserted oldest → newest; the deck shows newest first).
for (let i = 0; i < 17; i++) await decision(agents.code, "coding", "act", `Run formatter pass ${i + 1}`, "Routine.");
await decision(agents.travel, "payments", "ask", "Renew personify.dev for $14", "Payments are set to always ask.");
await decision(agents.inbox, "email", "ask", "Decline Thursday's vendor call", "You've declined similar vendor calls, but not with this sender.");
await decision(agents.travel, "travel", "ask", "Book United 8:05am nonstop SFO → JFK, $412", "You tend to pick morning nonstops, but this is above your usual fare.");
await decision(agents.code, "coding", "ask", "Push 3 commits to origin/main", "You usually check pushes to main before they go out.");
await db.close();
console.log(`seeded ${dir}`);
