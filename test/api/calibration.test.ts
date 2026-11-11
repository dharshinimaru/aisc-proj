import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { PersistentCalibrator } from "../../src/api/persistentCalibrator.js";
import { TokenBucketLimiter } from "../../src/api/ratelimit.js";
import { UserStateService } from "../../src/core/state/userState.js";
import { AGENT_KEY, decideBody, grantAgent1, harness, noulOut, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => {
  h = await harness();
  await grantAgent1(h);
  h.engine.out = noulOut(0.9); // the engine is always 90% sure…
});
afterEach(async () => h.db.close());

/** An app instance with a FRESH calibrator over the same database — a cold start. */
const coldApp = (cal = new PersistentCalibrator(h.store)) => ({
  cal,
  app: createApp({
    store: h.store, engine: { version: "fake-v1", score: async () => noulOut(0.9) }, calibrator: cal,
    state: new UserStateService(h.store, null), limiter: new TokenBucketLimiter(1000, 1000),
    userAuth: { userByKey: async () => null }, adminKeyHash: null,
  }),
});
const call = async (app: ReturnType<typeof createApp>, path: string, body: unknown) => {
  const r = await app.request(path, { method: "POST", headers: { authorization: `Bearer ${AGENT_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json() as Promise<any>;
};
const loop = async (app: ReturnType<typeof createApp>, outcome: "accepted" | "rejected") => {
  const d = await call(app, "/v1/decide", decideBody());
  await call(app, "/v1/report_outcome", { decision_id: d.decision_id, outcome, signal: "explicit" });
  return d;
};

describe("hierarchical calibration through the API", () => {
  it("learns from outcomes within the same process, writes calibration rows, and bumps calibration_version", async () => {
    const cal = new PersistentCalibrator(h.store);
    const { app } = coldApp(cal);
    const first = await call(app, "/v1/decide", decideBody());
    expect(first.answers.ok.value).toBeCloseTo(0.9); // no outcomes yet → pass-through
    const v0 = (await h.db.query<{ calibration_version: string }>("SELECT calibration_version FROM decisions"))[0]!.calibration_version;
    expect(v0).toMatch(/^hier-v2:/); // pooled logistic prior (hier-v1 was the isotonic prior)
    expect(v0).not.toBe("identity-v0");

    // …but the user rejects every time: confidence must fall toward reality.
    for (let i = 0; i < 12; i++) await loop(app, "rejected");
    const after = await call(app, "/v1/decide", decideBody());
    expect(after.answers.ok.value).toBeLessThan(0.6);

    const [row] = await h.db.query<{ params: { n_outcomes: number; version: string; ece: number | null; knots: unknown[] } }>(
      "SELECT params FROM calibration WHERE user_id = 'usr_a' AND domain = 'coding' AND question_type = 'noul'");
    expect(row!.params.n_outcomes).toBe(12);
    expect(row!.params.ece).not.toBeNull();
    expect(row!.params.knots.length).toBeGreaterThan(2);
    const versions = (await h.db.query<{ calibration_version: string }>("SELECT DISTINCT calibration_version FROM decisions")).map((r) => r.calibration_version);
    expect(versions.length).toBeGreaterThan(2); // version string changes as n grows
  });

  it("a cold start rebuilds identical calibration from stored outcomes, and counts a new outcome exactly once", async () => {
    const warm = coldApp();
    for (let i = 0; i < 6; i++) await loop(warm.app, "rejected");
    const expected = (await call(warm.app, "/v1/decide", decideBody())).answers.ok.value;

    const cold = coldApp(); // new calibrator, empty memory
    const got = (await call(cold.app, "/v1/decide", decideBody())).answers.ok.value;
    expect(got).toBeCloseTo(expected, 10);

    // A cold instance receiving an outcome first (no decide before it) must not double count.
    const cold2 = coldApp();
    const d = await call(warm.app, "/v1/decide", decideBody());
    await call(cold2.app, "/v1/report_outcome", { decision_id: d.decision_id, outcome: "rejected", signal: "explicit" });
    const [row] = await h.db.query<{ params: { n_outcomes: number } }>("SELECT params FROM calibration WHERE user_id = 'usr_a' AND question_type = 'noul'");
    expect(row!.params.n_outcomes).toBe(7); // 6 replayed + 1 new, not 8
  });

  it("calibration rows are included in the user's export and removed on delete", async () => {
    const { app } = coldApp();
    await loop(app, "accepted");
    const ex = await h.req("GET", "/v1/profile/usr_a/export", "user-key-a");
    expect(ex.body.calibration).toHaveLength(1);
    expect(ex.body.calibration[0]).toMatchObject({ user: "usr_a", domain: "coding", question_type: "noul", n_outcomes: 1 });
    await h.req("DELETE", "/v1/profile/usr_a", "user-key-a");
    expect(await h.db.query("SELECT 1 FROM calibration WHERE user_id = 'usr_a'")).toHaveLength(0);
  });
});
