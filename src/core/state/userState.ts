import type { DecisionRecord, Domain, OutcomeRecord, UserId, UserStateSnapshot } from "../../shared/decision.js";
import type { Queryable, Row } from "../store/db.js";
import { newId, type Store } from "../store/store.js";
import type { LessonExtractor } from "./lessons.js";

export const MIN_SUPPORT = 3;

/** Verification rule: support ≥ 3 and contradictions ≤ 1/3 of support. */
export const isVerified = (support: number, contradictions: number): boolean =>
  support >= MIN_SUPPORT && contradictions * 3 <= support;

const norm = (t: string): string => t.toLowerCase().replace(/\s+/g, " ").trim();

export class UserStateService {
  constructor(private readonly store: Store, private readonly extractor: LessonExtractor | null = null) {}

  private async snapshotRow(user: UserId, domain: Domain, q: Queryable): Promise<UserStateSnapshot | null> {
    const rows = await q.query<Row>("SELECT snapshot FROM user_state WHERE user_id = $1 AND domain = $2", [user, domain]);
    return rows[0] ? (rows[0].snapshot as UserStateSnapshot) : null;
  }

  /** Snapshot for (user, domain), or null when nothing has been verified yet. */
  async load(user: UserId, domain: Domain): Promise<UserStateSnapshot | null> {
    const snap = await this.snapshotRow(user, domain, this.store.db);
    if (!snap) return null;
    return { ...snap, recent_decision_ids: await this.store.recentDecisionIds(user, domain) };
  }

  /** All snapshots for export. */
  async loadAll(user: UserId, q: Queryable = this.store.db): Promise<UserStateSnapshot[]> {
    const rows = await q.query<Row>("SELECT snapshot FROM user_state WHERE user_id = $1 ORDER BY domain", [user]);
    return rows.map((r) => r.snapshot as UserStateSnapshot);
  }

  /**
   * After an outcome: extract a candidate lesson (Haiku, redacted) and update lesson_candidates;
   * promote to user_state only when verified. Fail-open: extractor errors never break the caller.
   * Returns true when a lesson was recorded.
   */
  async learn(decision: DecisionRecord, outcome: OutcomeRecord): Promise<boolean> {
    if (!this.extractor) return false;
    try {
      const existing = (await this.store.db.query<{ text: string }>(
        "SELECT text FROM lesson_candidates WHERE user_id = $1 AND domain = $2 ORDER BY support DESC LIMIT 10",
        [decision.user, decision.domain],
      )).map((r) => r.text);
      const cand = await this.extractor.extract({ decision, outcome, existing });
      if (!cand) return false;
      return await this.applyCandidate(decision.user, decision.domain, decision.id, cand.text, cand.stance);
    } catch {
      return false;
    }
  }

  async applyCandidate(user: UserId, domain: Domain, decisionId: string, text: string, stance: "supports" | "contradicts"): Promise<boolean> {
    return this.store.db.tx(async (q) => {
      const rows = await q.query<{ id: string; text: string; support: number; contradictions: number; source_decisions: string[] }>(
        "SELECT id, text, support, contradictions, source_decisions FROM lesson_candidates WHERE user_id = $1 AND domain = $2",
        [user, domain],
      );
      let row = rows.find((r) => norm(r.text) === norm(text));
      if (!row) {
        if (stance === "contradicts") return false; // nothing to contradict
        const id = newId("les");
        await q.query(
          "INSERT INTO lesson_candidates (id, user_id, domain, text, support, contradictions, source_decisions) VALUES ($1,$2,$3,$4,1,0,$5)",
          [id, user, domain, text, [decisionId]],
        );
        row = { id, text, support: 1, contradictions: 0, source_decisions: [decisionId] };
      } else if (!row.source_decisions.includes(decisionId)) {
        // The same decision can only count once per lesson.
        const support = row.support + (stance === "supports" ? 1 : 0);
        const contradictions = row.contradictions + (stance === "contradicts" ? 1 : 0);
        const sources = [...row.source_decisions, decisionId];
        await q.query(
          "UPDATE lesson_candidates SET support = $2, contradictions = $3, source_decisions = $4 WHERE id = $1",
          [row.id, support, contradictions, sources],
        );
        row = { ...row, support, contradictions, source_decisions: sources };
      }
      await this.reconcile(q, user, domain, row);
      return true;
    });
  }

  /** Promote when verified; if an already-promoted lesson stops verifying, flag it unverified (engine ignores it). */
  private async reconcile(
    q: Queryable, user: UserId, domain: Domain,
    lesson: { text: string; support: number; contradictions: number },
  ): Promise<void> {
    const verified = isVerified(lesson.support, lesson.contradictions);
    const snap = await this.snapshotRow(user, domain, q);
    const now = new Date().toISOString();
    const prefs = snap?.preferences ?? [];
    const i = prefs.findIndex((p) => norm(p.text) === norm(lesson.text));
    if (i < 0 && !verified) return; // never enters user state before verification
    const entry = { text: lesson.text, support: lesson.support, contradictions: lesson.contradictions, verified };
    if (i >= 0) prefs[i] = entry;
    else prefs.push(entry);
    const next: UserStateSnapshot = {
      user, domain, preferences: prefs,
      recent_decision_ids: [], stated_goals: snap?.stated_goals ?? [], updated_at: now,
    };
    await q.query(
      `INSERT INTO user_state (user_id, domain, snapshot, updated_at) VALUES ($1,$2,$3::jsonb,now())
       ON CONFLICT (user_id, domain) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = now()`,
      [user, domain, JSON.stringify(next)],
    );
  }
}
