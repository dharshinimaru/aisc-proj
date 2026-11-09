import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgliteDb, type Db } from "../../src/core/store/db.js";
import { migrate } from "../../src/core/store/migrate.js";
import { Store } from "../../src/core/store/store.js";
import { UserStateService, isVerified } from "../../src/core/state/userState.js";
import { HaikuLessonExtractor, type LessonExtractor } from "../../src/core/state/lessons.js";
import { redact } from "../../src/core/state/redact.js";
import type { DecisionRecord, OutcomeRecord } from "../../src/shared/decision.js";

let db: Db;
let store: Store;
beforeEach(async () => { db = await createPgliteDb(); await migrate(db); store = new Store(db); await store.ensureUser("usr_a"); });
afterEach(async () => db.close());

describe("verification rule", () => {
  it("needs support >= 3 and contradictions <= support/3", () => {
    expect(isVerified(2, 0)).toBe(false);
    expect(isVerified(3, 0)).toBe(true);
    expect(isVerified(3, 1)).toBe(true);
    expect(isVerified(3, 2)).toBe(false);
    expect(isVerified(6, 2)).toBe(true);
    expect(isVerified(6, 3)).toBe(false);
  });
});

describe("UserStateService", () => {
  const svc = () => new UserStateService(store);

  it("promotes only at support 3 and never earlier", async () => {
    const s = svc();
    await s.applyCandidate("usr_a", "travel", "dec_1", "prefers aisle seats", "supports");
    await s.applyCandidate("usr_a", "travel", "dec_2", "Prefers  aisle seats", "supports");
    expect(await s.load("usr_a", "travel")).toBeNull();
    await s.applyCandidate("usr_a", "travel", "dec_3", "prefers aisle seats", "supports");
    const snap = await s.load("usr_a", "travel");
    expect(snap?.preferences).toEqual([{ text: "prefers aisle seats", support: 3, contradictions: 0, verified: true }]);
  });

  it("counts a decision once per lesson and ignores contradictions of unknown lessons", async () => {
    const s = svc();
    expect(await s.applyCandidate("usr_a", "d", "dec_1", "x", "contradicts")).toBe(false);
    await s.applyCandidate("usr_a", "d", "dec_1", "likes x", "supports");
    await s.applyCandidate("usr_a", "d", "dec_1", "likes x", "supports");
    const [row] = await db.query<{ support: number }>("SELECT support FROM lesson_candidates");
    expect(row!.support).toBe(1);
  });

  it("flags a promoted lesson unverified when contradictions exceed a third", async () => {
    const s = svc();
    for (let i = 1; i <= 3; i++) await s.applyCandidate("usr_a", "d", `dec_${i}`, "likes x", "supports");
    await s.applyCandidate("usr_a", "d", "dec_4", "likes x", "contradicts");
    expect((await s.load("usr_a", "d"))?.preferences[0]?.verified).toBe(true);
    await s.applyCandidate("usr_a", "d", "dec_5", "likes x", "contradicts");
    expect((await s.load("usr_a", "d"))?.preferences[0]?.verified).toBe(false);
  });

  it("learn() is fail-open and uses the extractor", async () => {
    const dec = { id: "dec_1", user: "usr_a", domain: "d", questions: {}, answers: {} } as unknown as DecisionRecord;
    const out = { outcome: "accepted", signal: "explicit" } as OutcomeRecord;
    const boom: LessonExtractor = { extract: async () => { throw new Error("llm down"); } };
    expect(await new UserStateService(store, boom).learn(dec, out)).toBe(false);
    const ok: LessonExtractor = { extract: async () => ({ text: "likes y", stance: "supports" }) };
    expect(await new UserStateService(store, ok).learn(dec, out)).toBe(true);
  });
});

describe("HaikuLessonExtractor", () => {
  it("redacts what it sends and parses the lesson", async () => {
    let sent = "";
    const ex = new HaikuLessonExtractor({ complete: async (a) => { sent = a.user; return { text: '{"lesson":"prefers email","stance":"supports"}', inputTokens: 1, outputTokens: 1 }; } });
    const dec = { domain: "d", questions: { q: { type: "noul", instructions: "mail bob@example.com or call +1 415 555 0100" } }, answers: { q: { value: 0.9 } } } as unknown as DecisionRecord;
    const r = await ex.extract({ decision: dec, outcome: { outcome: "accepted", signal: "explicit", note: "see https://x.io/secret" } as OutcomeRecord, existing: [] });
    expect(r).toEqual({ text: "prefers email", stance: "supports" });
    expect(sent).not.toMatch(/bob@example|555|x\.io/);
  });
  it("redact scrubs keys and long numbers", () => {
    expect(redact("key sk-abcdef1234567890 acct 123456789")).toBe("key [secret] acct [number]");
  });
});
