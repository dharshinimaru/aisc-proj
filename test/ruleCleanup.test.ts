import { describe, expect, it } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import { openStore } from "../src/daemon/store.js";
import { cleanStoredRules } from "../src/engine/ruleCleanup.js";
import { rule } from "./helpers/engineFixtures.js";

const dec = (id: string, repo: string): Decision => ({
  id, userId: "u", timestamp: "2026-01-01T00:00:00Z", source: "history", type: "scope",
  context: { repo, stack: [], phase: "unknown" }, options: [], outcome: { status: "kept" },
});

describe("cleanStoredRules", () => {
  it("deactivates endorsing, Recommended and own-worktree rules; downgrades once-seen strong ones; keeps good rules", () => {
    const store = openStore(":memory:");
    store.upsertDecision(dec("w1", "d2-b"));
    store.upsertDecision(dec("w2", "personify-intelligence"));
    store.upsertDecision(dec("r1", "TWIN"));
    const rules = [
      rule("rm", { text: "Accept agent-proposed git rm deletions", decisionType: "destructive" }),
      rec("rec", "When a choice is offered, pick the option marked Recommended."),
      rule("wt-scope", { text: "Run npm test", scope: { kind: "repo", repo: "d2-a" } }),
      rule("wt-src", { text: "Prefer small commits", sourceDecisionIds: ["w1", "w2"] }),
      rule("good", { text: "Ask before deleting files", decisionType: "destructive", sourceDecisionIds: ["r1"] }),
      rule("mixed", { text: "Prefer small diffs", sourceDecisionIds: ["w1", "r1"] }),
      rule("once", { text: "Keep summaries short", timesSeen: 1, strength: "strong" }),
    ];
    for (const r of rules) store.upsertRule(r);
    const report = cleanStoredRules(store);
    expect(report).toEqual({ scanned: 7, deactivatedBadText: 2, deactivatedOwnWorktree: 2, downgradedToWeak: 1 });
    const by = Object.fromEntries(store.listRules().map((r) => [r.id, r]));
    for (const id of ["rm", "rec", "wt-scope", "wt-src"]) expect(by[id]!.active).toBe(false);
    for (const id of ["good", "mixed", "once"]) expect(by[id]!.active).toBe(true);
    expect(by.once!.strength).toBe("weak");
    expect(by.good!.strength).toBe(rules[4]!.strength);
    expect(store.listRules()).toHaveLength(7); // nothing deleted
  });

  it("is idempotent", () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("rm", { text: "Accept git rm", decisionType: "destructive" }));
    cleanStoredRules(store);
    expect(cleanStoredRules(store)).toMatchObject({ deactivatedBadText: 0, deactivatedOwnWorktree: 0, downgradedToWeak: 0 });
  });
});

function rec(id: string, text: string) {
  return rule(id, { text, decisionType: "ask_or_proceed" });
}
