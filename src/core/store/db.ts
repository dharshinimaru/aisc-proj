/**
 * Minimal Postgres seam. Production uses the Neon serverless driver; tests and local dev use
 * PGlite (in-process Postgres). Everything above this file only sees `Db`.
 */
import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "@neondatabase/serverless";

export type Row = Record<string, unknown>;

export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Run several statements atomically. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Run a multi-statement script (migrations). No parameters. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** PGlite: in-memory when `dataDir` is omitted, persisted to disk otherwise (npm run dev:api). */
export async function createPgliteDb(dataDir?: string): Promise<Db> {
  // PGlite creates the data directory itself but not its parents (fresh clone: no .personify/ yet).
  if (dataDir && !dataDir.includes("://")) mkdirSync(dataDir, { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  return {
    async query<T extends Row>(sql: string, params: unknown[] = []) {
      const res = await pg.query<T>(sql, params);
      return res.rows;
    },
    async tx(fn) {
      return pg.transaction(async (t) =>
        fn({
          async query<T extends Row>(sql: string, params: unknown[] = []) {
            return (await t.query<T>(sql, params)).rows;
          },
        }),
      );
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    async close() {
      await pg.close();
    },
  };
}

/** Neon serverless driver over a pooled WebSocket connection (works on Node and Vercel). */
export function createNeonDb(connectionString: string): Db {
  const pool = new Pool({ connectionString });
  return {
    async query<T extends Row>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params);
      return res.rows as T[];
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({
          async query<T extends Row>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params)).rows as T[];
          },
        });
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * DATABASE_URL set → Neon. Otherwise PGlite (persisted at PERSONIFY_PGLITE_DIR if set, else in-memory).
 * Neon is never migrated automatically: run `npm run db:migrate` deliberately.
 */
export async function createDbFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<Db> {
  if (env.DATABASE_URL) return createNeonDb(env.DATABASE_URL);
  return createPgliteDb(env.PERSONIFY_PGLITE_DIR);
}
