import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli/index.js";
import { computeStats, statsCommand, statsLines, weekStart } from "../../src/cli/stats.js";
import type { DecisionRecord, OutcomeKind, OutcomeRecord, ProfileExport } from "../../src/shared/decision.js";
import { PersonifyError } from "../../src/sdk/errors.js";
import { tempHome } from "./helpers.js";

const NOW = new Date("2026-11-08T12:00:00Z"); // a Sunday
const Q = { approve: { type: "noul" as const, instructions: "Would she approve this command?" } };

let n = 0;
function dec(ts: string, action: "act" | "ask" | "interrupt", shadow: boolean, p: number): DecisionRecord {
  return {
    id: `dec_${++n}`,
    user: "usr_f",
    agent: "agt_c",
    domain: "coding",
    ts,
    state_digest: { secret: "SHOULD_NOT_PRINT" },
    questions: Q,
    raw: { approve: { type: "noul", p } },
    answers: { approve: { value: p } },
    action,
    threshold: 0.9,
    engine_version: "v0",
    calibration_version: "c0",
    shadow,
    holdout: false,
    latency_ms: 5,
    cost_usd: 0,
  };
}
const out = (d: DecisionRecord, outcome: OutcomeKind, ts = "2026-11-08T00:00:00Z"): OutcomeRecord => ({
  id: `out_${++n}`,
  decision_id: d.id,
  ts,
  outcome,
  signal: "implicit",
});

function fixture(): ProfileExport {
  const L1 = dec("2026-11-03T10:00:00Z", "act", false, 0.9);
  const L2 = dec("2026-11-04T10:00:00Z", "act", false, 0.9);
  const L3 = dec("2026-11-05T10:00:00Z", "act", false, 0.9);
  const L4 = dec("2026-11-05T11:00:00Z", "ask", false, 0.6);
  const L5 = dec("2026-10-28T10:00:00Z", "act", false, 0.9); // acted, no outcome
  const L6 = dec("2026-10-29T10:00:00Z", "ask", false, 0.6);
  const S1 = dec("2026-11-06T10:00:00Z", "ask", true, 0.8);
  const S2 = dec("2026-11-06T11:00:00Z", "ask", true, 0.8);
  const S3 = dec("2026-11-07T10:00:00Z", "ask", true, 0.3);
  const S4 = dec("2026-11-07T11:00:00Z", "ask", true, 0.5); // never reported
  const S5 = dec("2026-11-08T11:30:00Z", "ask", true, 0.5); // inside the grace period
  const OLD = dec("2026-09-01T10:00:00Z", "act", false, 0.9); // outside the 8-week window
  return {
    user: "usr_f",
    exported_at: NOW.toISOString(),
    grants: [],
    state: [],
    calibration: [{ user: "usr_f", domain: "coding", question_type: "noul", version: "c0", n_outcomes: 5, knots: [], ece: 0.1, brier: 0.2, updated_at: "t" }],
    decisions: [L1, L2, L3, L4, L5, L6, S1, S2, S3, S4, S5, OLD],
    outcomes: [
      out(L1, "accepted"),
      out(L2, "accepted", "2026-11-04T11:00:00Z"),
      out(L2, "undone", "2026-11-04T12:00:00Z"), // latest wins
      out(L3, "rejected"),
      out(L4, "accepted"),
      out(L6, "accepted"),
      out(S1, "accepted"),
      out(S2, "rejected"),
      out(S3, "rejected"),
      out(OLD, "disputed"),
    ],
  };
}

describe("computeStats", () => {
  const s = computeStats(fixture(), { now: NOW });

  it("buckets by UTC week and computes the weekly ask rate over live decisions", () => {
    expect(weekStart(new Date("2026-11-08T12:00:00Z"))).toBe("2026-11-02");
    expect(weekStart(new Date("2026-11-02T00:00:00Z"))).toBe("2026-11-02");
    expect(s.decisions).toBe(11); // the 2026-09 decision is outside the window
    expect(s.weekly).toEqual([
      { week: "2026-10-26", decisions: 2, live: 2, shadow: 0, asked: 1, askRate: 0.5 },
      { week: "2026-11-02", decisions: 9, live: 4, shadow: 5, asked: 1, askRate: 0.25 },
    ]);
  });

  it("accuracy on acted decisions uses the latest outcome; undo/dispute uses any outcome", () => {
    expect(s.acted.total).toBe(4);
    expect(s.acted.labeled).toBe(3);
    expect(s.acted.accuracy).toMatchObject({ k: 1, n: 3 });
    expect(s.acted.undoDispute).toMatchObject({ k: 1, n: 4, rate: 0.25 });
  });

  it("shadow accuracy only looks at shadow decisions with outcomes", () => {
    expect(s.shadow.total).toBe(5);
    expect(s.shadow.labeled).toBe(3);
    expect(s.shadow.accuracy).toMatchObject({ k: 2, n: 3 });
    expect(s.shadow.brier).toBeCloseTo(((0.2) ** 2 + 0.8 ** 2 + 0.3 ** 2) / 3, 6);
  });

  it("outcome reporting rate excludes decisions inside the grace period", () => {
    expect(s.reporting.all).toMatchObject({ k: 8, n: 10 });
    expect(s.reporting.live).toMatchObject({ k: 5, n: 6 });
    expect(s.reporting.shadow).toMatchObject({ k: 3, n: 4 });
  });

  it("reports stored and measured calibration error per domain/type", () => {
    expect(s.calibration).toHaveLength(1);
    expect(s.calibration[0]).toMatchObject({ domain: "coding", questionType: "noul", storedEce: 0.1, nOutcomes: 5 });
    expect(s.calibration[0]!.measuredN).toBe(8);
    expect(s.calibration[0]!.measuredEce).toBeGreaterThan(0);
  });

  it("handles an empty export without dividing by zero", () => {
    const e = computeStats({ ...fixture(), decisions: [], outcomes: [], calibration: [] }, { now: NOW });
    expect(e.acted.accuracy.rate).toBeNull();
    expect(e.reporting.all.rate).toBeNull();
    const text = statsLines(e).join("\n");
    expect(text).toContain("no decisions in range");
    expect(text).toContain("no calibration fitted yet");
  });
});

describe("statsLines / statsCommand", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));

  it("renders the production metrics table without printing state or answers", () => {
    const text = statsLines(computeStats(fixture(), { now: NOW })).join("\n");
    for (const needle of ["Ask rate per week", "accuracy on acted decisions", "undo / dispute rate", "shadow accuracy", "outcome reporting rate", "Calibration error", "2026-11-02", "25.0%", "33.3%"]) {
      expect(text).toContain(needle);
    }
    expect(text).toContain("early"); // all samples are tiny
    expect(text).not.toContain("SHOULD_NOT_PRINT");
  });

  it("fetches the export through the SDK for the requested user and supports --json", async () => {
    const t = tempHome();
    cleanups.push(t.cleanup);
    const asked: string[] = [];
    const client = { export: async (u: string) => (asked.push(u), fixture()) };
    const r = await statsCommand(["--user", "usr_f", "--json", "--weeks", "8"], t.env, { client, now: NOW });
    expect(r.code).toBe(0);
    expect(asked).toEqual(["usr_f"]);
    expect(JSON.parse(r.lines[0]!).acted.undoDispute.rate).toBe(0.25);
  });

  it("explains missing config instead of crashing, and never prints the key on API errors", async () => {
    const t = tempHome();
    cleanups.push(t.cleanup);
    const none = await statsCommand([], t.env);
    expect(none.code).toBe(1);
    expect(none.lines.join(" ")).toContain("PERSONIFY_API_KEY");

    const client = { export: async () => { throw new PersonifyError("HTTP 403", { status: 403 }); } };
    const denied = await statsCommand(["--user", "usr_f"], t.env, { client });
    expect(denied.code).toBe(1);
    expect(denied.lines.join(" ")).toContain("HTTP 403");
    expect((await statsCommand(["--user", "usr_f", "--weeks", "0"], t.env, { client })).code).toBe(1);
  });

  it("is wired into `personify stats`", async () => {
    const t = tempHome();
    cleanups.push(t.cleanup);
    const prev = process.env.PERSONIFY_HOME;
    const prevUrl = process.env.PERSONIFY_API_URL;
    const prevKey = process.env.PERSONIFY_API_KEY;
    process.env.PERSONIFY_HOME = join(t.home, "scratch-personify"); // the .personify dir itself
    delete process.env.PERSONIFY_API_URL;
    delete process.env.PERSONIFY_API_KEY;
    mkdirSync(process.env.PERSONIFY_HOME, { recursive: true });
    writeFileSync(join(process.env.PERSONIFY_HOME, "config"), "# nothing configured\n");
    chmodSync(join(process.env.PERSONIFY_HOME, "config"), 0o600);
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: unknown) => void logs.push(String(m));
    try {
      expect(await main(["stats"])).toBe(1);
    } finally {
      console.log = orig;
      for (const [k, v] of [["PERSONIFY_HOME", prev], ["PERSONIFY_API_URL", prevUrl], ["PERSONIFY_API_KEY", prevKey]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(logs.join("\n")).toContain("PERSONIFY_API_KEY");
  });
});

describe("makeEnv / PERSONIFY_HOME", () => {
  it("PERSONIFY_HOME is the .personify directory itself; unset falls back to <home>/.personify", async () => {
    const { makeEnv } = await import("../../src/cli/env.js");
    const prev = process.env.PERSONIFY_HOME;
    try {
      delete process.env.PERSONIFY_HOME;
      expect(makeEnv("/home/u", 0).personifyDir).toBe("/home/u/.personify");
      process.env.PERSONIFY_HOME = "/scratch/pf";
      const e = makeEnv("/home/u", 0);
      expect(e.personifyDir).toBe("/scratch/pf");
      expect(e.dbPath).toBe("/scratch/pf/personify.db");
      expect(e.claudeDir).toBe("/home/u/.claude"); // agent configs are not relocated
    } finally {
      if (prev === undefined) delete process.env.PERSONIFY_HOME;
      else process.env.PERSONIFY_HOME = prev;
    }
  });
});
