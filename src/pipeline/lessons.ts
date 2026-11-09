/**
 * Lesson verification (Track C pipeline). A candidate lesson enters user_state only after repeat outcomes
 * confirm it: support >= 3 and contradictions <= 1/3 of support. A promoted lesson whose evidence later
 * degrades is removed again. lesson_candidates rows are kept (their counters keep growing); the outcome
 * store is never touched.
 */
import type { UserStateSnapshot } from "../shared/decision.js";
import { asObj, type PipelineDb } from "./types.js";

export const MIN_SUPPORT = 3;
export const MAX_CONTRADICTION_RATIO = 1 / 3;

export const isVerified = (support: number, contradictions: number): boolean =>
  support >= MIN_SUPPORT && contradictions <= support * MAX_CONTRADICTION_RATIO;

export interface LessonSummary {
  considered: number;
  promoted: number;
  refreshed: number;
  demoted: number;
}

type Pref = UserStateSnapshot["preferences"][number];

export async function verifyLessons(db: PipelineDb, now: Date = new Date()): Promise<LessonSummary> {
  const cands = await db.query(
    `SELECT user_id, domain, text, support, contradictions FROM lesson_candidates ORDER BY user_id, domain, created_at, id`,
  );
  const byKey = new Map<string, { user: string; domain: string; rows: typeof cands }>();
  for (const c of cands) {
    const k = `${c.user_id}\u0000${c.domain}`;
    const g = byKey.get(k) ?? { user: String(c.user_id), domain: String(c.domain), rows: [] };
    g.rows.push(c);
    byKey.set(k, g);
  }
  const sum: LessonSummary = { considered: cands.length, promoted: 0, refreshed: 0, demoted: 0 };

  for (const g of byKey.values()) {
    const existing = await db.query(`SELECT snapshot FROM user_state WHERE user_id = $1 AND domain = $2`, [g.user, g.domain]);
    const snap: UserStateSnapshot = existing[0]
      ? asObj<UserStateSnapshot>(existing[0].snapshot)
      : { user: g.user, domain: g.domain, preferences: [], recent_decision_ids: [], stated_goals: [], updated_at: now.toISOString() };
    const prefs: Pref[] = [...snap.preferences];
    let changed = false;

    for (const c of g.rows) {
      const text = String(c.text);
      const support = Number(c.support);
      const contradictions = Number(c.contradictions);
      const i = prefs.findIndex((p) => p.text === text);
      if (isVerified(support, contradictions)) {
        const next: Pref = { text, support, contradictions, verified: true };
        if (i < 0) {
          prefs.push(next);
          sum.promoted++;
          changed = true;
        } else if (prefs[i]!.support !== support || prefs[i]!.contradictions !== contradictions || !prefs[i]!.verified) {
          prefs[i] = next;
          sum.refreshed++;
          changed = true;
        }
      } else if (i >= 0) {
        prefs.splice(i, 1);
        sum.demoted++;
        changed = true;
      }
    }
    if (!changed) continue;
    const next: UserStateSnapshot = { ...snap, preferences: prefs, updated_at: now.toISOString() };
    await db.query(
      `INSERT INTO user_state (user_id, domain, snapshot, updated_at) VALUES ($1,$2,$3::jsonb,$4)
       ON CONFLICT (user_id, domain) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = EXCLUDED.updated_at`,
      [g.user, g.domain, JSON.stringify(next), now],
    );
  }
  return sum;
}
