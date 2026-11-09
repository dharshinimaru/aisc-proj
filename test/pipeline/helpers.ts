import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { PipelineDb } from "../../src/pipeline/types.js";

export interface TestDb extends PipelineDb {
  pg: PGlite;
}

export async function makeDb(): Promise<TestDb> {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(readFileSync(new URL("../../db/schema.sql", import.meta.url), "utf8"));
  return {
    pg,
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      return (await pg.query<T>(sql, params)).rows;
    },
  };
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let seq = 0;

export async function addUser(db: PipelineDb, id: string): Promise<void> {
  await db.query(`INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
}

export interface Seed {
  user: string;
  ts: Date;
  p: number;
  yes: boolean;
  domain?: string;
}

/** A noul decision (raw p, live answer = raw p) with its outcome. */
export async function addNoul(db: PipelineDb, s: Seed): Promise<string> {
  const id = `dec_${++seq}`;
  const q = { approve: { type: "noul", instructions: "Would she approve this command?" } };
  await db.query(
    `INSERT INTO decisions (id, user_id, agent_id, domain, ts, state_digest, questions, raw, answers, action, threshold, engine_version, calibration_version, shadow, latency_ms)
     VALUES ($1,$2,'agt_1',$3,$4,'{}'::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,'ask',0.9,'v0','c0',true,5)`,
    [id, s.user, s.domain ?? "coding", s.ts, JSON.stringify(q), JSON.stringify({ approve: { type: "noul", p: s.p } }), JSON.stringify({ approve: { value: s.p } })],
  );
  await db.query(`INSERT INTO outcomes (id, decision_id, ts, outcome, signal) VALUES ($1,$2,$3,$4,'implicit')`, [
    `out_${id}`,
    id,
    new Date(s.ts.getTime() + 1000),
    s.yes ? "accepted" : "rejected",
  ]);
  return id;
}

export const NOW = new Date("2026-11-08T12:00:00Z");
export const daysAgo = (d: number, jitterHours = 0): Date => new Date(NOW.getTime() - d * 86_400_000 + jitterHours * 3_600_000);

/** Seed `perUser` train decisions (10..30 days ago) and `perUser` held-out decisions (0..6 days ago). */
export async function seedPeriods(
  db: PipelineDb,
  opts: { users: string[]; perUser: number; trainTruth: (p: number) => number; heldTruth: (p: number) => number; seed?: number },
): Promise<void> {
  const rand = rng(opts.seed ?? 7);
  for (const u of opts.users) {
    await addUser(db, u);
    for (const period of ["train", "held"] as const) {
      for (let i = 0; i < opts.perUser; i++) {
        const p = 0.55 + rand() * 0.4;
        const truth = period === "train" ? opts.trainTruth(p) : opts.heldTruth(p);
        const day = period === "train" ? 10 + rand() * 20 : 0.2 + rand() * 6;
        await addNoul(db, { user: u, ts: daysAgo(day), p, yes: rand() < truth });
      }
    }
  }
}
