import { readFile } from "node:fs/promises";
import type { Db } from "./db.js";

/** db/schema.sql is the single source of truth. All statements are CREATE ... IF NOT EXISTS (idempotent). */
const SCHEMA_URL = new URL("../../../db/schema.sql", import.meta.url);

export async function migrate(db: Db): Promise<void> {
  const sql = await readFile(SCHEMA_URL, "utf8");
  await db.exec(sql);
}
