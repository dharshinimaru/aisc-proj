import { describe, it, expect } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import { buildVerificationRules, COMPLAINT_PATTERNS } from "../src/engine/verificationRules.js";

const dec = (id: string, chosen: string, extra: Partial<Decision> = {}): Decision => ({
  id,
  userId: "u",
  timestamp: "2026-01-01T00:00:00Z",
  source: "history",
  type: "ask_or_proceed",
  context: { stack: [], phase: "unknown" },
  options: [],
  chosen,
  signal: "correction",
  outcome: { status: "reverted" },
  ...extra,
});

describe("verification rules", () => {
  const ds = [
    dec("a", "says connected nothign has been read yet"),
    dec("b", "i dont see u learnign anything from my calendar"),
    dec("c", "Just makes me put in the Gmail, then takes me straight to the world."),
    dec("d", "no i want you to EXACTLY copy this world UI"),
    dec("e", "can u run the sim i dont wanna do it manually"),
    dec("f", "interrupted"), // action objection: ignored
    dec("g", "EXACTLY like this", { signal: "accept" }), // not a reject
    dec("h", "totally unrelated complaint"),
  ];
  const rejects = new Set(["a", "b", "c", "d", "e", "f", "h"]);

  it("emits done_ness rules with pointers to supporting decisions", () => {
    const rules = buildVerificationRules(ds, rejects, "2026-02-01T00:00:00Z");
    expect(rules.length).toBeGreaterThanOrEqual(3);
    expect(rules.length).toBeLessThanOrEqual(6);
    for (const r of rules) {
      expect(r.decisionType).toBe("done_ness");
      expect(r.active).toBe(true);
      expect(r.text.length).toBeLessThan(120);
      expect(r.sourceDecisionIds.length).toBe(r.timesSeen);
    }
    const e2e = rules.find((r) => r.id === "verify:e2e-before-done")!;
    expect(e2e.sourceDecisionIds).toEqual(expect.arrayContaining(["a", "b", "c"]));
    expect(e2e.strength).toBe("strong");
    const ref = rules.find((r) => r.id === "verify:match-reference-exactly")!;
    expect(ref.sourceDecisionIds).toEqual(["d"]); // "g" is an accept, never a source
    expect(ref.strength).toBe("weak");
  });

  it("ignores action objections, unlabeled and unmatched decisions; never copies user text", () => {
    const rules = buildVerificationRules(ds, rejects);
    const ids = rules.flatMap((r) => r.sourceDecisionIds);
    expect(ids).not.toContain("f");
    expect(ids).not.toContain("g");
    expect(ids).not.toContain("h");
    expect(JSON.stringify(rules)).not.toMatch(/nothign|calendar|Gmail/);
    expect(buildVerificationRules(ds, new Set())).toEqual([]);
  });

  it("has 3-6 patterns", () => {
    expect(COMPLAINT_PATTERNS.length).toBeGreaterThanOrEqual(3);
    expect(COMPLAINT_PATTERNS.length).toBeLessThanOrEqual(6);
  });
});
