/** `npm run db:migrate` — applies db/schema.sql (idempotent) to DATABASE_URL. Run deliberately; nothing calls this automatically. */
import { createNeonDb } from "../core/store/db.js";
import { migrate } from "../core/store/migrate.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
const db = createNeonDb(url);
await migrate(db);
await db.close();
console.log("Schema applied.");
