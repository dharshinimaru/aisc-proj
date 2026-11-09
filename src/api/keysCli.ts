/**
 * Mint a key. The key is printed once; only its sha256 is stored.
 *   npm run keys -- agent <owner> <name>
 *   npm run keys -- user <user_id>
 * Targets DATABASE_URL (Neon) if set, else the local dev PGlite store.
 */
import { randomBytes } from "node:crypto";
import { createDbFromEnv } from "../core/store/db.js";
import { migrate } from "../core/store/migrate.js";
import { Store } from "../core/store/store.js";

const [kind, a, b] = process.argv.slice(2);
if (!process.env.DATABASE_URL) process.env.PERSONIFY_PGLITE_DIR ??= ".personify/dev-pglite";
const db = await createDbFromEnv();
if (!process.env.DATABASE_URL) await migrate(db);
const store = new Store(db);
if (kind === "agent" && a && b) {
  const key = `agk_${randomBytes(16).toString("hex")}`;
  const id = await store.createAgent({ owner: a, name: b, apiKey: key });
  console.log(`agent ${id}\nkey   ${key}`);
} else if (kind === "user" && a) {
  const key = `usk_${randomBytes(16).toString("hex")}`;
  await store.createUserKey(a, key);
  console.log(`user ${a}\nkey  ${key}`);
} else {
  console.error("usage: keys agent <owner> <name> | keys user <user_id>");
  process.exitCode = 1;
}
await db.close();
