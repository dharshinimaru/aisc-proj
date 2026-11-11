import type { Answer, CalibrationKey, CalibrationParams, Calibrator, Domain, RawScore, UserId } from "../shared/decision.js";
import { HierarchicalCalibrator } from "../core/calibration/index.js";
import type { Store } from "../core/store/store.js";
import { deriveTruths } from "./truth.js";

/** A calibrator that must load a user's history before a new outcome for them is written. */
export interface Hydrating {
  hydrate(user: UserId, domain: Domain): Promise<void>;
}
export const isHydrating = (c: Calibrator): c is Calibrator & Hydrating => typeof (c as Partial<Hydrating>).hydrate === "function";

/**
 * Track A's production calibrator (HierarchicalCalibrator with the pooled logistic map as its prior) keeps its state in memory. This wrapper makes it durable for serverless:
 *  - observe(): updates the calibrator (visible to the very next calibrate()) and upserts the user's
 *    CalibrationParams into the `calibration` table.
 *  - hydrate(): on first touch of a (user, domain) in this process, replays that user's stored outcomes through
 *    observe() so the calibrator equals what it was before the cold start. Called before an outcome is inserted,
 *    so the new outcome is observed exactly once.
 * Limits: pooled priors (Track C's weekly '*' rows) are not loaded — the calibrator has no import hook — and a
 * warm instance does not see outcomes written through another instance after it hydrated.
 */
export class PersistentCalibrator implements Calibrator, Hydrating {
  private readonly hydrated = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly inner: Calibrator & { params(key: CalibrationKey): CalibrationParams } = new HierarchicalCalibrator({ prior: "logistic" }),
  ) {}

  hydrate(user: UserId, domain: Domain): Promise<void> {
    const k = `${user}\u0000${domain}`;
    let p = this.hydrated.get(k);
    if (!p) {
      p = this.replay(user, domain).catch((e) => { this.hydrated.delete(k); throw e; });
      this.hydrated.set(k, p);
    }
    return p;
  }

  private async replay(user: UserId, domain: Domain): Promise<void> {
    const rows = await this.store.db.query<{ decision_id: string; outcome_id: string }>(
      `SELECT o.decision_id, o.id AS outcome_id FROM outcomes o JOIN decisions d ON d.id = o.decision_id
       WHERE d.user_id = $1 AND d.domain = $2 ORDER BY o.ts, o.id`,
      [user, domain],
    );
    const decisions = new Map<string, Awaited<ReturnType<Store["getDecision"]>>>();
    for (const { decision_id, outcome_id } of rows) {
      if (!decisions.has(decision_id)) decisions.set(decision_id, await this.store.getDecision(decision_id));
      const d = decisions.get(decision_id);
      const o = (await this.store.listOutcomesForDecision(decision_id)).find((x) => x.id === outcome_id);
      if (!d || !o) continue;
      for (const [name, truth] of Object.entries(deriveTruths(d, o))) {
        const raw = d.raw[name];
        if (raw) await this.inner.observe({ user, domain, question_type: raw.type }, raw, truth);
      }
    }
  }

  async calibrate(key: CalibrationKey, raw: RawScore): Promise<{ answer: Answer; version: string }> {
    await this.hydrate(key.user, key.domain);
    return this.inner.calibrate(key, raw);
  }

  async observe(key: CalibrationKey, raw: RawScore, truth: string | number | boolean): Promise<void> {
    await this.hydrate(key.user, key.domain);
    await this.inner.observe(key, raw, truth);
    await this.persist(key);
  }

  async refitPriors(): Promise<void> {
    await this.inner.refitPriors();
  }

  private async persist(key: CalibrationKey): Promise<void> {
    const params = this.inner.params(key);
    await this.store.db.query(
      `INSERT INTO calibration (user_id, domain, question_type, params, updated_at) VALUES ($1,$2,$3,$4::jsonb, now())
       ON CONFLICT (user_id, domain, question_type) DO UPDATE SET params = EXCLUDED.params, updated_at = now()`,
      [key.user, key.domain, key.question_type, JSON.stringify(params)],
    );
  }
}
