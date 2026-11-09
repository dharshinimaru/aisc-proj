import { describe, expect, it } from "vitest";
import type { CalibrationKey } from "../../src/shared/decision.js";
import { HierarchicalCalibrator, applyKnots, ece, fitIsotonic, brier } from "../../src/core/calibration/index.js";

const key = (user: string, question_type: CalibrationKey["question_type"] = "noul"): CalibrationKey => ({
  user,
  domain: "code_review",
  question_type,
});

/** Deterministic LCG so tests don't depend on Math.random. */
function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

describe("isotonic", () => {
  it("pools violators into a monotone map", () => {
    const knots = fitIsotonic([
      { x: 0.1, y: 0 },
      { x: 0.2, y: 1 },
      { x: 0.3, y: 0 },
      { x: 0.9, y: 1 },
    ]);
    for (let i = 1; i < knots.length; i++) expect(knots[i]!.calibrated).toBeGreaterThanOrEqual(knots[i - 1]!.calibrated);
    expect(applyKnots(knots, 0.95)).toBe(1);
    expect(applyKnots(knots, 0)).toBeCloseTo(0);
  });
  it("is identity with no data", () => {
    expect(applyKnots([], 0.37)).toBe(0.37);
  });
});

describe("metrics", () => {
  it("ece is 0 for perfectly calibrated bins and brier matches by hand", () => {
    expect(ece([0.5, 0.5], [1, 0])).toBe(0);
    expect(ece([0.9, 0.9], [0, 0])).toBeCloseTo(0.9);
    expect(brier([1, 0], [1, 1])).toBe(0.5);
    expect(ece([], [])).toBeNull();
  });
});

describe("HierarchicalCalibrator", () => {
  it("is identity before any data", async () => {
    const c = new HierarchicalCalibrator();
    const { answer } = await c.calibrate(key("u1"), { type: "noul", p: 0.8 });
    expect(answer).toEqual({ value: 0.8 });
  });

  it("pooled prior corrects systematic overconfidence only after refitPriors()", async () => {
    const c = new HierarchicalCalibrator();
    const r = rng(1);
    // Model says 0.9 but the truth is 0.6 across many users.
    for (let u = 0; u < 10; u++) {
      for (let i = 0; i < 20; i++) {
        await c.observe(key(`pool${u}`), { type: "noul", p: 0.9 }, r() < 0.6);
      }
    }
    const fresh = key("newcomer");
    const before = (await c.calibrate(fresh, { type: "noul", p: 0.9 })).answer as { value: number };
    expect(before.value).toBeCloseTo(0.9);
    await c.refitPriors();
    const after = (await c.calibrate(fresh, { type: "noul", p: 0.9 })).answer as { value: number };
    expect(after.value).toBeGreaterThan(0.5);
    expect(after.value).toBeLessThan(0.7);
  });

  it("observe() changes the very next calibrate() for that user, shrunk toward the prior", async () => {
    const c = new HierarchicalCalibrator({ priorWeight: 20, minPooled: 1 });
    const k = key("u");
    // Prior is identity (nothing pooled yet refit). User always says yes at p=0.9 but the truth is no.
    for (let i = 0; i < 5; i++) await c.observe(k, { type: "noul", p: 0.9 }, false);
    const five = ((await c.calibrate(k, { type: "noul", p: 0.9 })).answer as { value: number }).value;
    // w = 5/25 = 0.2, user map says 0 → 0.9 − 0.2·0.9 = 0.72
    expect(five).toBeCloseTo(0.72, 5);
    for (let i = 0; i < 55; i++) await c.observe(k, { type: "noul", p: 0.9 }, false);
    const sixty = ((await c.calibrate(k, { type: "noul", p: 0.9 })).answer as { value: number }).value;
    // w = 60/80 = 0.75 → 0.225
    expect(sixty).toBeCloseTo(0.225, 5);
  });

  it("users do not leak into each other before a prior refit", async () => {
    const c = new HierarchicalCalibrator();
    for (let i = 0; i < 40; i++) await c.observe(key("a"), { type: "noul", p: 0.9 }, false);
    const b = (await c.calibrate(key("b"), { type: "noul", p: 0.9 })).answer as { value: number };
    expect(b.value).toBeCloseTo(0.9);
  });

  it("choice: calibrates top-1 and rescales the rest so the distribution sums to 1", async () => {
    const c = new HierarchicalCalibrator({ minPooled: 1 });
    const k = key("u", "choice");
    const raw = { type: "choice" as const, distribution: { a: 0.8, b: 0.15, c: 0.05 } };
    for (let i = 0; i < 20; i++) await c.observe(k, raw, "b"); // top-1 (a) is always wrong
    const { answer } = await c.calibrate(k, raw);
    const ans = answer as { value: string; distribution: Record<string, number>; confidence: number };
    expect(ans.value).toBe("a");
    expect(ans.confidence).toBeLessThan(0.8);
    expect(Object.values(ans.distribution).reduce((s, x) => s + x, 0)).toBeCloseTo(1);
    expect(ans.distribution.a).toBeCloseTo(ans.confidence);
    // ratio of the non-top options is preserved
    expect(ans.distribution.b! / ans.distribution.c!).toBeCloseTo(3);
  });

  it("score: observes integer truths and returns a numeric value", async () => {
    const c = new HierarchicalCalibrator();
    const k = key("u", "score");
    const raw = { type: "score" as const, distribution: { "1": 0.1, "2": 0.1, "3": 0.2, "4": 0.5, "5": 0.1 } };
    await c.observe(k, raw, 4);
    const { answer } = await c.calibrate(k, raw);
    const ans = answer as { value: number; distribution: Record<string, number> };
    expect(ans.value).toBe(4);
    expect(Object.values(ans.distribution).reduce((s, x) => s + x, 0)).toBeCloseTo(1);
  });

  it("handles a degenerate top-1 of 1.0 without NaN", async () => {
    const c = new HierarchicalCalibrator();
    const k = key("u", "choice");
    const raw = { type: "choice" as const, distribution: { a: 1, b: 0, c: 0 } };
    for (let i = 0; i < 10; i++) await c.observe(k, raw, "b");
    const ans = (await c.calibrate(k, raw)).answer as { distribution: Record<string, number> };
    for (const v of Object.values(ans.distribution)) expect(Number.isFinite(v)).toBe(true);
    expect(Object.values(ans.distribution).reduce((s, x) => s + x, 0)).toBeCloseTo(1);
  });

  it("report() gives prequential ECE/Brier that improve on raw for a miscalibrated user", async () => {
    const c = new HierarchicalCalibrator();
    const k = key("u");
    const r = rng(7);
    for (let i = 0; i < 200; i++) await c.observe(k, { type: "noul", p: 0.95 }, r() < 0.5);
    const rep = c.report(k);
    expect(rep.n).toBe(200);
    expect(rep.rawEce!).toBeGreaterThan(0.4);
    expect(rep.ece!).toBeLessThan(rep.rawEce!);
    expect(rep.brier!).toBeLessThan(rep.rawBrier!);
    const params = c.params(k);
    expect(params.n_outcomes).toBe(200);
    expect(params.knots.length).toBeGreaterThan(2);
    expect(c.report(key("nobody")).ece).toBeNull();
  });
});
