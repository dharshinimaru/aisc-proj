import { describe, expect, it } from "vitest";
import { runWeekly, formatReport } from "../../src/pipeline/weekly.js";
import { addNoul, addUser, daysAgo, makeDb, NOW, rng, seedPeriods } from "./helpers.js";

const overconfident = (p: number): number => 0.25 + 0.5 * p; // raw says 0.9, reality ~0.7
const calibrated = (p: number): number => p;

describe("weekly pipeline: eval gate and engine_versions", () => {
  it("passes when the refit beats the current calibration on held-out data, staged at 10%", async () => {
    const db = await makeDb();
    await seedPeriods(db, { users: ["usr_a", "usr_b", "usr_c"], perUser: 150, trainTruth: overconfident, heldTruth: overconfident });
    const r = await runWeekly(db, { now: NOW });
    expect(r.gate.reasons).toEqual([]);
    expect(r.gate.pass).toBe(true);
    expect(r.gate.candidate.brier!).toBeLessThan(r.gate.current.brier!);
    expect(r.gate.candidate.ece!).toBeLessThan(r.gate.current.ece!);
    expect(r.rollout_pct).toBe(10);
    expect(r.activated).toBe(false);

    const [row] = await db.query(`SELECT version, rollout_pct, eval FROM engine_versions`);
    expect(row).toMatchObject({ version: r.version, rollout_pct: 10 });
    const ev = row!.eval as { gate: { pass: boolean }; priors: { user: string; knots: unknown[]; ece: number | null }[]; n_heldout: number };
    expect(ev.gate.pass).toBe(true);
    expect(ev.priors).toHaveLength(1);
    expect(ev.priors[0]).toMatchObject({ user: "*" });
    expect(ev.priors[0]!.ece).not.toBeNull();
    expect(ev.n_heldout).toBe(450);
    // staged: the live pooled priors are untouched until rollout reaches 100%
    expect(await db.query(`SELECT 1 FROM calibration`)).toHaveLength(0);
    expect(await db.query(`SELECT 1 FROM audit_log WHERE action = 'pipeline_weekly'`)).toHaveLength(1);
    expect(formatReport(r).join("\n")).toContain("PASS");
  });

  it("fails the gate and writes rollout_pct 0 when the held-out window shifts against the candidate", async () => {
    const db = await makeDb();
    // Trained on overconfident raw scores, but the recent week is perfectly calibrated: the refit would hurt.
    await seedPeriods(db, { users: ["usr_a", "usr_b", "usr_c"], perUser: 150, trainTruth: overconfident, heldTruth: calibrated });
    const r = await runWeekly(db, { now: NOW });
    expect(r.gate.pass).toBe(false);
    expect(r.gate.reasons.join(" ")).toMatch(/brier_not_improved/);
    expect(r.rollout_pct).toBe(0);
    const [row] = await db.query(`SELECT rollout_pct, eval FROM engine_versions`);
    expect(row!.rollout_pct).toBe(0);
    expect((row!.eval as { gate: { pass: boolean } }).gate.pass).toBe(false);
  });

  it("fails with insufficient held-out data and with no candidate priors", async () => {
    const db = await makeDb();
    await addUser(db, "usr_a");
    for (let i = 0; i < 40; i++) await addNoul(db, { user: "usr_a", ts: daysAgo(15), p: 0.6 + (i % 10) / 30, yes: i % 3 !== 0 });
    for (let i = 0; i < 5; i++) await addNoul(db, { user: "usr_a", ts: daysAgo(1), p: 0.8, yes: true });
    const r = await runWeekly(db, { now: NOW });
    expect(r.gate.pass).toBe(false);
    expect(r.gate.reasons.join(" ")).toMatch(/insufficient_heldout/);
    expect(r.rollout_pct).toBe(0);

    const empty = await makeDb();
    const e = await runWeekly(empty, { now: NOW });
    expect(e.gate.reasons).toContain("no_candidate_priors");
    expect(e.rollout_pct).toBe(0);
    expect(await empty.query(`SELECT 1 FROM engine_versions`)).toHaveLength(1);
  });

  it("activates the pooled priors in `calibration` only at 100% rollout", async () => {
    const db = await makeDb();
    await seedPeriods(db, { users: ["usr_a", "usr_b", "usr_c"], perUser: 150, trainTruth: overconfident, heldTruth: overconfident });
    const r = await runWeekly(db, { now: NOW, stagePct: 100 });
    expect(r.activated).toBe(true);
    const rows = await db.query(`SELECT user_id, domain, question_type, params FROM calibration`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: "*", domain: "coding", question_type: "noul" });
    expect((rows[0]!.params as { version: string }).version).toBe(r.version);
  });

  it("is idempotent, never lowers a hand-advanced rollout while passing, and drops it to 0 on failure", async () => {
    const db = await makeDb();
    await seedPeriods(db, { users: ["usr_a", "usr_b", "usr_c"], perUser: 150, trainTruth: overconfident, heldTruth: overconfident });
    const a = await runWeekly(db, { now: NOW });
    await db.query(`UPDATE engine_versions SET rollout_pct = 50 WHERE version = $1`, [a.version]);
    const b = await runWeekly(db, { now: NOW });
    expect(b.version).toBe(a.version);
    expect(b.rollout_pct).toBe(50);
    expect(await db.query(`SELECT 1 FROM engine_versions`)).toHaveLength(1);
    const c = await runWeekly(db, { now: NOW, gate: { minHeldOut: 100000 } });
    expect(c.version).toBe(a.version);
    expect(c.rollout_pct).toBe(0);
  });

  it("a newer refit compares against the priors already in force", async () => {
    const db = await makeDb();
    await seedPeriods(db, { users: ["usr_a", "usr_b", "usr_c"], perUser: 150, trainTruth: overconfident, heldTruth: overconfident });
    const first = await runWeekly(db, { now: NOW, stagePct: 100 });
    expect(first.activated).toBe(true);
    // Same world, same data: the activated priors are already as good as the refit, so no gain -> no rollout.
    const second = await runWeekly(db, { now: NOW });
    expect(second.gate.pass).toBe(false);
    expect(second.gate.reasons.join(" ")).toMatch(/brier_not_improved/);
    expect(second.rollout_pct).toBe(0);
  });

  it("never modifies decisions or outcomes (append-only store)", async () => {
    const db = await makeDb();
    await seedPeriods(db, { users: ["usr_a"], perUser: 60, trainTruth: overconfident, heldTruth: overconfident });
    const snap = async () =>
      JSON.stringify([
        await db.query(`SELECT * FROM decisions ORDER BY id`),
        await db.query(`SELECT * FROM outcomes ORDER BY id`),
      ]);
    const before = await snap();
    await runWeekly(db, { now: NOW, minPool: 10, gate: { minHeldOut: 10 } });
    expect(await snap()).toBe(before);
  });

  it("scores choice questions and ignores unlabeled ones", async () => {
    const db = await makeDb();
    await addUser(db, "usr_a");
    const q = { q0: { type: "choice", options: ["Postgres", "SQLite"], instructions: "x" } };
    const rand = rng(11);
    for (let i = 0; i < 80; i++) {
      const held = i % 2 === 0;
      const id = `dec_choice_${i}`;
      await db.query(
        `INSERT INTO decisions (id, user_id, agent_id, domain, ts, state_digest, questions, raw, answers, action, threshold, engine_version, calibration_version, shadow, latency_ms)
         VALUES ($1,'usr_a','agt_1','coding',$2,'{}'::jsonb,$3::jsonb,$4::jsonb,$5::jsonb,'ask',0.9,'v0','c0',true,5)`,
        [id, held ? daysAgo(2) : daysAgo(20), JSON.stringify(q), JSON.stringify({ q0: { type: "choice", distribution: { Postgres: 0.9, SQLite: 0.1 } } }), JSON.stringify({ q0: { value: "Postgres", distribution: { Postgres: 0.9, SQLite: 0.1 }, confidence: 0.9 } })],
      );
      // Postgres is right 60% of the time (the engine says 90%); every 10th held-out outcome is a free-text edit with no final (unlabelable).
      const edited = i % 10 === 8;
      await db.query(`INSERT INTO outcomes (id, decision_id, ts, outcome, final, signal) VALUES ($1,$2,now(),$3,$4::jsonb,'implicit')`, [
        `o_${id}`,
        id,
        edited ? "edited" : "accepted",
        edited ? null : JSON.stringify(rand() < 0.6 ? "Postgres" : "SQLite"),
      ]);
    }
    const r = await runWeekly(db, { now: NOW, minPool: 10, gate: { minHeldOut: 10 } });
    expect(r.gate.candidate.n).toBe(32); // 40 held-out minus the 8 unlabelable edits
    expect(r.gate.live.brier!).toBeGreaterThan(r.gate.candidate.brier!);
    expect(r.gate.pass).toBe(true);
  });
});

describe("weekly pipeline: lessons", () => {
  async function lesson(db: Awaited<ReturnType<typeof makeDb>>, id: string, support: number, contradictions: number, text = id) {
    await db.query(
      `INSERT INTO lesson_candidates (id, user_id, domain, text, support, contradictions, source_decisions) VALUES ($1,'usr_a','coding',$2,$3,$4,ARRAY['dec_x'])
       ON CONFLICT (id) DO UPDATE SET support = EXCLUDED.support, contradictions = EXCLUDED.contradictions`,
      [id, text, support, contradictions],
    );
  }
  const prefs = async (db: Awaited<ReturnType<typeof makeDb>>) => {
    const rows = await db.query(`SELECT snapshot FROM user_state WHERE user_id = 'usr_a'`);
    return rows[0] ? (rows[0].snapshot as { preferences: { text: string; support: number; contradictions: number; verified: boolean }[] }).preferences : [];
  };

  it("promotes only lessons with support >= 3 and contradictions <= 1/3 of support", async () => {
    const db = await makeDb();
    await addUser(db, "usr_a");
    await lesson(db, "too-few", 2, 0);
    await lesson(db, "exactly-three", 3, 0);
    await lesson(db, "one-in-three", 3, 1);
    await lesson(db, "two-in-six", 6, 2);
    await lesson(db, "too-contradicted", 6, 3);
    await lesson(db, "two-in-three", 3, 2);
    const r = await runWeekly(db, { now: NOW });
    expect(r.lessons).toMatchObject({ considered: 6, promoted: 3, demoted: 0 });
    const p = await prefs(db);
    expect(p.map((x) => x.text).sort()).toEqual(["exactly-three", "one-in-three", "two-in-six"]);
    expect(p.every((x) => x.verified)).toBe(true);
  });

  it("refreshes counts, demotes lessons whose evidence degrades, and is idempotent", async () => {
    const db = await makeDb();
    await addUser(db, "usr_a");
    await lesson(db, "L1", 3, 0);
    await lesson(db, "L2", 4, 1);
    await runWeekly(db, { now: NOW });
    const again = await runWeekly(db, { now: NOW });
    expect(again.lessons).toMatchObject({ promoted: 0, refreshed: 0, demoted: 0 });

    await lesson(db, "L1", 5, 1);
    await lesson(db, "L2", 4, 3);
    const r = await runWeekly(db, { now: NOW });
    expect(r.lessons).toMatchObject({ promoted: 0, refreshed: 1, demoted: 1 });
    expect(await prefs(db)).toEqual([{ text: "L1", support: 5, contradictions: 1, verified: true }]);
    expect(await db.query(`SELECT 1 FROM lesson_candidates`)).toHaveLength(2); // candidates are kept
  });

  it("keeps existing preferences that have no candidate row", async () => {
    const db = await makeDb();
    await addUser(db, "usr_a");
    await db.query(`INSERT INTO user_state (user_id, domain, snapshot) VALUES ('usr_a','coding',$1::jsonb)`, [
      JSON.stringify({ user: "usr_a", domain: "coding", preferences: [{ text: "manual", support: 9, contradictions: 0, verified: true }], recent_decision_ids: ["dec_1"], stated_goals: ["g"], updated_at: "t" }),
    ]);
    await lesson(db, "L1", 3, 0);
    await runWeekly(db, { now: NOW });
    const rows = await db.query(`SELECT snapshot FROM user_state WHERE user_id='usr_a'`);
    const snap = rows[0]!.snapshot as { preferences: { text: string }[]; stated_goals: string[]; recent_decision_ids: string[] };
    expect(snap.preferences.map((p) => p.text)).toEqual(["manual", "L1"]);
    expect(snap.stated_goals).toEqual(["g"]);
    expect(snap.recent_decision_ids).toEqual(["dec_1"]);
  });
});
