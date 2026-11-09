/** `npm run dev:api` — the API on Node with PGlite persisted under .personify/. Never touches Neon. */
import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { createAppFromEnv } from "./factory.js";

const env = { ...process.env };
delete env.DATABASE_URL; // dev:api always runs on PGlite
env.PERSONIFY_PGLITE_DIR ??= ".personify/dev-pglite";
env.ADMIN_API_KEY ??= `adm_${randomBytes(12).toString("hex")}`;

const { app, store, db } = await createAppFromEnv(env);

// First run: seed one agent, one user and a wildcard grant so the loop works immediately. Keys are shown once.
const seeded = (await db.query("SELECT 1 FROM agents LIMIT 1")).length === 0;
if (seeded) {
  const agentKey = `agk_${randomBytes(16).toString("hex")}`;
  const userKey = `usk_${randomBytes(16).toString("hex")}`;
  const agent = await store.createAgent({ owner: "dev", name: "dev-agent", apiKey: agentKey });
  await store.createUserKey("usr_dev", userKey);
  await store.upsertGrant({ user: "usr_dev", agent, domains: ["*"] });
  console.log(`Seeded dev data (shown once):\n  agent ${agent}  key ${agentKey}\n  user  usr_dev  key ${userKey}`);
}

const port = Number(env.PORT ?? 8787);
serve({ fetch: app.fetch, port });
console.log(`Personify API on http://localhost:${port} (PGlite at ${env.PERSONIFY_PGLITE_DIR})`);
if (!process.env.ADMIN_API_KEY) console.log(`  admin key for this run: ${env.ADMIN_API_KEY}`);
