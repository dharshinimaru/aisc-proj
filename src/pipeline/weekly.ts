#!/usr/bin/env node
/**
 * Weekly pipeline (Track C): `npm run pipeline:weekly`.
 *
 *  1. verify/promote lessons      (support >= 3, contradictions <= 1/3 of support)
 *  2. refit pooled calibration priors on outcomes BEFORE the cutoff (default: 7 days ago)
 *  3. eval gate: candidate vs current engine+calibration on outcomes AFTER the cutoff
 *  4. write engine_versions: rollout_pct = 0 if the gate fails, else the stage (default 10)
 *     The candidate priors live in engine_versions.eval.priors. They replace the pooled `calibration`
 *     rows (user_id '*') only when the rollout reaches 100.
 *
 * Never migrates, never touches decisions/outcomes (append-only), never logs state or context.
 * Store: Track B's createDbFromEnv: DATABASE_URL = Neon (never auto-migrated), else PGlite at PERSONIFY_PGLITE_DIR
 * (migrated automatically, like the API) or in-memory when unset.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createDbFromEnv, type Db } from "../core/store/db.js";
import { migrate } from "../core/store/migrate.js";
import type { CalibrationParams } from "../shared/decision.js";
import { activatePriors, fitPriors, loadCurrentPriors, loadLabeled } from "./calibrationFit.js";
import { DEFAULT_GATE, runGate, withHeldOutQuality, type GateConfig, type GateResult } from "./evalGate.js";
import { verifyLessons, type LessonSummary } from "./lessons.js";
import type { PipelineDb } from "./types.js";

export interface WeeklyOptions {
  now?: Date;
  /** Days of most recent decisions held out of the fit and used by the gate. Default 7. */
  holdoutDays?: number;
  /** Rollout percentage written when the gate passes. Default 10. */
  stagePct?: number;
  /** Minimum pooled events per (domain, type) to emit a prior. Default 30. */
  minPool?: number;
  gate?: Partial<GateConfig>;
}

export interface WeeklyReport {
  version: string;
  rollout_pct: number;
  activated: boolean;
  cutoff: string;
  n_train: number;
  n_heldout: number;
  priors: number;
  gate: GateResult;
  lessons: LessonSummary;
}

const ymd = (d: Date): string => d.toISOString().slice(0, 10).replaceAll("-", "");

function versionFor(now: Date, priors: CalibrationParams[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(priors.map((p) => [p.domain, p.question_type, p.n_outcomes, p.knots])))
    .digest("hex")
    .slice(0, 8);
  return `cal-${ymd(now)}-${digest}`;
}

export async function runWeekly(db: PipelineDb, opts: WeeklyOptions = {}): Promise<WeeklyReport> {
  const now = opts.now ?? new Date();
  const holdoutDays = opts.holdoutDays ?? 7;
  const stagePct = Math.max(0, Math.min(100, Math.round(opts.stagePct ?? 10)));
  const cutoff = new Date(now.getTime() - holdoutDays * 86_400_000);

  const lessons = await verifyLessons(db, now);

  const train = await loadLabeled(db, { to: cutoff });
  const heldOut = await loadLabeled(db, { from: cutoff });
  const current = await loadCurrentPriors(db);

  const draft = fitPriors(train, { version: "pending", minPool: opts.minPool, now });
  const version = versionFor(now, draft);
  const fitted = draft.map((p) => ({ ...p, version }));
  const gate = runGate(heldOut, fitted, current, { ...DEFAULT_GATE, ...opts.gate });
  const priors = withHeldOutQuality(heldOut, fitted);

  const evalDoc = {
    kind: "pooled_calibration_refit",
    cutoff: cutoff.toISOString(),
    holdout_days: holdoutDays,
    n_train: train.length,
    n_heldout: heldOut.length,
    gate: { pass: gate.pass, reasons: gate.reasons, thresholds: gate.thresholds },
    candidate: gate.candidate,
    current: gate.current,
    live: gate.live,
    lessons,
    priors,
  };
  const wanted = gate.pass ? stagePct : 0;
  const rows = await db.query<{ rollout_pct: number }>(
    `INSERT INTO engine_versions (version, eval, rollout_pct) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (version) DO UPDATE SET eval = EXCLUDED.eval,
       rollout_pct = CASE WHEN EXCLUDED.rollout_pct = 0 THEN 0 ELSE GREATEST(engine_versions.rollout_pct, EXCLUDED.rollout_pct) END
     RETURNING rollout_pct`,
    [version, JSON.stringify(evalDoc), wanted],
  );
  const rollout = Number(rows[0]?.rollout_pct ?? wanted);

  let activated = false;
  if (gate.pass && rollout === 100 && priors.length > 0) {
    await activatePriors(db, priors);
    activated = true;
  }

  await db.query(`INSERT INTO audit_log (actor, action, meta) VALUES ('system', 'pipeline_weekly', $1::jsonb)`, [
    JSON.stringify({ version, pass: gate.pass, rollout_pct: rollout, activated, n_heldout: heldOut.length }),
  ]);

  return { version, rollout_pct: rollout, activated, cutoff: cutoff.toISOString(), n_train: train.length, n_heldout: heldOut.length, priors: priors.length, gate, lessons };
}

export function formatReport(r: WeeklyReport): string[] {
  const f = (n: number | null): string => (n === null ? "  n/a " : n.toFixed(4));
  const row = (name: string, m: GateResult["candidate"]): string =>
    `  ${name.padEnd(10)} n=${String(m.n).padStart(5)}  brier ${f(m.brier)}  ece ${f(m.ece)}  user-ece ${f(m.ece_user_mean)}  acc ${f(m.accuracy)}`;
  return [
    `pipeline:weekly  ${r.version}`,
    `  lessons    considered ${r.lessons.considered}, promoted ${r.lessons.promoted}, refreshed ${r.lessons.refreshed}, demoted ${r.lessons.demoted}`,
    `  data       train ${r.n_train} decisions, held-out ${r.n_heldout} (cutoff ${r.cutoff.slice(0, 10)}), ${r.priors} prior(s)`,
    row("candidate", r.gate.candidate),
    row("current", r.gate.current),
    row("live", r.gate.live),
    `  gate       ${r.gate.pass ? "PASS" : "FAIL"}${r.gate.reasons.length ? ` (${r.gate.reasons.join("; ")})` : ""}`,
    `  rollout    ${r.rollout_pct}%${r.activated ? " (priors activated)" : ""}`,
  ];
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(argv: string[]): Promise<number> {
  let db: Db;
  try {
    db = await createDbFromEnv();
    // Same policy as the API factory: PGlite is migrated automatically; Neon only via `npm run db:migrate`.
    if (!process.env.DATABASE_URL) await migrate(db);
  } catch (err) {
    console.error(`pipeline:weekly: cannot open the store: ${err instanceof Error ? err.message : "unexpected error"}`);
    return 1;
  }
  try {
    const num = (n: string): number | undefined => (flag(argv, n) !== undefined ? Number(flag(argv, n)) : undefined);
    const report = await runWeekly(db, { holdoutDays: num("--holdout-days"), stagePct: num("--stage-pct"), minPool: num("--min-pool") });
    console.log(formatReport(report).join("\n"));
    return 0;
  } catch (err) {
    console.error(`pipeline:weekly failed: ${err instanceof Error ? err.message : "unexpected error"}`);
    return 1;
  } finally {
    await db.close().catch(() => undefined);
  }
}

function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
if (isEntryPoint()) void main(process.argv.slice(2)).then((c) => process.exit(c));
