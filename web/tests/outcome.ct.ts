import { describe, expect, it } from "vitest";
import { buildOutcome } from "@/lib/outcome";

describe("buildOutcome", () => {
  it("maps swipes to explicit outcomes", () => {
    expect(buildOutcome("dec_1", "yes")).toEqual({ decision_id: "dec_1", outcome: "accepted", signal: "explicit" });
    expect(buildOutcome("dec_1", "no")).toEqual({ decision_id: "dec_1", outcome: "rejected", signal: "explicit" });
  });
  it("encodes 'not like that' as an edit carrying the chip", () => {
    expect(buildOutcome("dec_1", "not_like_that", "cheaper")).toEqual({ decision_id: "dec_1", outcome: "edited", signal: "explicit", final: "cheaper" });
  });
  it("trims and caps the free-text note", () => {
    const r = buildOutcome("dec_1", "not_like_that", "other", `  ${"a".repeat(400)} `);
    expect(r.note).toHaveLength(280);
    expect(buildOutcome("dec_1", "not_like_that", "other", "   ").note).toBeUndefined();
  });
});
