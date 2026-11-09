import { describe, expect, it } from "vitest";
import { applyKnots, deriveTruth, ece, fitIsotonic } from "../../src/pipeline/calibrationFit.js";
import { isVerified } from "../../src/pipeline/lessons.js";
import { rng } from "./helpers.js";

describe("isotonic fit", () => {
  it("produces monotone knots and pools violators", () => {
    const rand = rng(3);
    const pts = Array.from({ length: 500 }, () => {
      const p = rand();
      return { p, y: rand() < 0.2 + 0.6 * p ? 1 : 0 };
    });
    const k = fitIsotonic(pts);
    expect(k.length).toBeGreaterThan(2);
    expect(k.length).toBeLessThanOrEqual(20);
    for (let i = 1; i < k.length; i++) {
      expect(k[i]!.raw).toBeGreaterThanOrEqual(k[i - 1]!.raw);
      expect(k[i]!.calibrated).toBeGreaterThanOrEqual(k[i - 1]!.calibrated);
    }
    expect(fitIsotonic([])).toEqual([]);
    const flat = fitIsotonic([{ p: 0.1, y: 1 }, { p: 0.9, y: 0 }]);
    expect(flat).toHaveLength(1);
    expect(flat[0]!.calibrated).toBeCloseTo(0.5);
  });

  it("interpolates, clamps the ends, and passes through with no knots", () => {
    const k = [{ raw: 0.2, calibrated: 0.1 }, { raw: 0.8, calibrated: 0.7 }];
    expect(applyKnots(k, 0.5)).toBeCloseTo(0.4);
    expect(applyKnots(k, 0.05)).toBe(0.1);
    expect(applyKnots(k, 0.99)).toBe(0.7);
    expect(applyKnots([], 0.42)).toBe(0.42);
    expect(applyKnots(undefined, 0.42)).toBe(0.42);
  });

  it("ece is 0 for perfectly calibrated bins and positive otherwise", () => {
    expect(ece([{ p: 1, y: 1 }, { p: 0, y: 0 }])).toBe(0);
    expect(ece([{ p: 0.9, y: 0 }, { p: 0.9, y: 0 }])).toBeCloseTo(0.9);
    expect(ece([])).toBeNull();
  });
});

describe("ground truth from outcomes", () => {
  const noul = { type: "noul" as const, instructions: "x" };
  const choice = { type: "choice" as const, options: ["a", "b"], instructions: "x" };

  it("noul: accepted = yes, everything else = no; finals win", () => {
    expect(deriveTruth({ q: noul }, "accepted", undefined, null)).toEqual({ q: true });
    for (const o of ["rejected", "edited", "undone", "returned", "disputed"]) expect(deriveTruth({ q: noul }, o, undefined, null)).toEqual({ q: false });
    expect(deriveTruth({ q: noul }, "rejected", undefined, { q: true })).toEqual({ q: true });
  });

  it("choice: needs a declared final; unknown or missing finals are unlabeled", () => {
    expect(deriveTruth({ q: choice }, "accepted", "b", null)).toEqual({ q: "b" });
    expect(deriveTruth({ q: choice }, "accepted", "zzz", null)).toEqual({});
    expect(deriveTruth({ q: choice }, "edited", undefined, null)).toEqual({});
    expect(deriveTruth({ a: choice, b: choice }, "accepted", "a", { a: "a" })).toEqual({ a: "a" });
  });

  it("lesson verification rule boundaries", () => {
    expect(isVerified(2, 0)).toBe(false);
    expect(isVerified(3, 0)).toBe(true);
    expect(isVerified(3, 1)).toBe(true);
    expect(isVerified(3, 2)).toBe(false);
    expect(isVerified(9, 3)).toBe(true);
    expect(isVerified(9, 4)).toBe(false);
  });
});
