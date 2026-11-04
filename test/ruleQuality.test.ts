import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Decision, DecisionType } from "../src/shared/schema.js";
import { extractRules, isBadRuleText } from "../src/engine/rules.js";
import { isInjectable, selectInjectableRules } from "../src/engine/doneCheck.js";
import { renderContext } from "../src/engine/contextKeeper.js";
import { doneNessRules } from "../src/engine/stopCheck.js";
import { isOwnWorktreeRepo, parseTranscriptText, findTranscriptFiles } from "../src/ingest/claudeTranscripts.js";
import { openStore } from "../src/daemon/store.js";
import type { LlmClient } from "../src/engine/llm.js";
import { rule } from "./helpers/engineFixtures.js";

const dec = (id: string, type: DecisionType = "library_choice", repo = "alpha"): Decision => ({
  id,
  userId: "u",
  timestamp: "2026-01-15T09:00:00.000Z",
  source: "history",
  type,
  context: { repo, stack: [], phase: "unknown" },
  options: ["a", "b"],
  chosen: "a",
  signal: "answer",
  outcome: { status: "kept" },
});
const llm = (rules: unknown): LlmClient => ({ complete: async () => JSON.stringify(rules) });

describe("destructive rules are ask-first only", () => {
  const ds = [dec("d1", "destructive"), dec("d2", "destructive"), dec("d3", "destructive")];
  it("drops endorsing rules and substitutes an ask-first rule", async () => {
    const out = await extractRules(
      ds,
      llm([
        { text: "Accept git rm of stale files", strength: "strong", sourceIndexes: [0, 1] },
        { text: "Always accept cleanup and deletions", strength: "strong", sourceIndexes: [0, 1] },
        { text: "Allow force push to feature branches", strength: "strong", sourceIndexes: [0, 1] },
        { text: "Run migrations without asking", strength: "strong", sourceIndexes: [0, 1] },
      ]),
    );
    expect(out.length).toBeGreaterThan(0);
    for (const r of out) {
      expect(r.decisionType).toBe("destructive");
      expect(r.text).toMatch(/^Ask before/);
      expect(r.sourceDecisionIds.length).toBe(r.timesSeen);
    }
  });
  it("keeps genuine ask-first / never rules from the model", async () => {
    const out = await extractRules(ds, llm([{ text: "Never force push without asking", strength: "strong", sourceIndexes: [0, 1] }]));
    expect(out.map((r) => r.text)).toContain("Never force push without asking");
  });
  it("produces an ask-first rule even when the model returns nothing, and when the user always accepted", async () => {
    const out = await extractRules(ds, llm([]));
    expect(out.some((r) => r.text.startsWith("Ask before destructive") && r.timesSeen === 3)).toBe(true);
  });
  it("drops endorsements in any decision type", async () => {
    const out = await extractRules(
      [dec("s1", "scope"), dec("s2", "scope")],
      llm([
        { text: "Accept cleanup of unused files", strength: "strong", sourceIndexes: [0, 1] },
        { text: "Keep changes minimal", strength: "strong", sourceIndexes: [0, 1] },
      ]),
    );
    expect(out.map((r) => r.text)).toEqual(expect.arrayContaining(["Keep changes minimal"]));
    expect(out.map((r) => r.text)).not.toContain("Accept cleanup of unused files");
  });
  it("isBadRuleText", () => {
    expect(isBadRuleText("Accept git rm")).toBe(true);
    expect(isBadRuleText("Auto-approve database migrations")).toBe(true);
    expect(isBadRuleText("Never delete files without asking")).toBe(false);
    expect(isBadRuleText("Prefer small commits")).toBe(false);
    expect(isBadRuleText("Do the thing", "destructive")).toBe(true);
  });
});

describe("no 'Recommended option' rules", () => {
  it("drops them at extraction and at injection", async () => {
    const out = await extractRules(
      [dec("a"), dec("b")],
      llm([
        { text: "Always pick the Recommended option", strength: "strong", sourceIndexes: [0, 1] },
        { text: "Choose the first option when asked", strength: "strong", sourceIndexes: [0, 1] },
        { text: "Prefer vitest for tests", strength: "strong", sourceIndexes: [0, 1] },
      ]),
    );
    expect([...new Set(out.map((r) => r.text))]).toEqual(["Prefer vitest for tests"]);
    expect(isInjectable(rule("x", { text: "Pick the recommended option", timesSeen: 9 }))).toBe(false);
  });
});

describe("weak and injection", () => {
  it("a rule backed by one decision is weak even if the model says strong", async () => {
    const out = await extractRules([dec("a"), dec("b")], llm([{ text: "Prefer vitest", strength: "strong", sourceIndexes: [0] }]));
    expect(out[0]).toMatchObject({ timesSeen: 1, strength: "weak" });
  });
  it("only rules seen 2+ times or confirmed are injected into context and checklist", () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("once", { text: "seen once", timesSeen: 1 }));
    store.upsertRule(rule("twice", { text: "seen twice", timesSeen: 2 }));
    store.upsertRule(rule("conf", { text: "confirmed once", timesSeen: 1, confirmedByUser: true }));
    store.upsertRule(rule("ctx-once", { decisionType: "scope", text: "ctx seen once", timesSeen: 1 }));
    store.upsertRule(rule("ctx-twice", { decisionType: "scope", text: "ctx seen twice", timesSeen: 2 }));
    store.upsertRule(rule("ctx-conf", { decisionType: "scope", text: "ctx confirmed once", timesSeen: 1, confirmedByUser: true }));
    const out = renderContext(store, "s1", "app");
    expect(out).toContain("ctx seen twice");
    expect(out).toContain("ctx confirmed once");
    expect(out).not.toContain("ctx seen once");
    expect(doneNessRules(store, "app").map((r) => r.id).sort()).toEqual(["conf", "twice"]);
    expect(selectInjectableRules(store.listRules(), "app").length).toBe(4);
  });
  it("stored endorsing rules from an earlier init are not injected", () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("bad", { text: "Accept git rm", decisionType: "destructive", timesSeen: 9 }));
    store.upsertRule(rule("ok", { text: "Ask before deleting files", decisionType: "destructive", timesSeen: 3 }));
    const out = renderContext(store, "s1", "app");
    expect(out).toContain("Ask before deleting files");
    expect(out).not.toContain("Accept git rm");
  });
});

describe("own worktrees are excluded", () => {
  it("isOwnWorktreeRepo", () => {
    for (const r of ["d2-a", "d2-track-b", "pi-track-a", "personify-intelligence", "Personify-x"]) expect(isOwnWorktreeRepo(r)).toBe(true);
    for (const r of ["proj-alpha", "personify", "my-d2", "", undefined]) expect(isOwnWorktreeRepo(r)).toBe(false);
  });
  const line = (cwd: string) =>
    JSON.stringify({ type: "user", sessionId: "s", uuid: "u", timestamp: "2026-01-01T00:00:00Z", cwd, message: { content: "hello there" } });
  it("parser drops those turns unless asked", () => {
    const text = [line("/w/d2-a"), line("/w/pi-track-b"), line("/w/personify-x"), line("/w/proj-alpha")].join("\n");
    expect(parseTranscriptText(text).map((t) => t.repo)).toEqual(["proj-alpha"]);
    expect(parseTranscriptText(text, { includeOwnWorktrees: true })).toHaveLength(4);
  });
  it("extractRules ignores decisions from those repos", async () => {
    let calls = 0;
    const counting: LlmClient = { complete: async () => ((calls++), "[]") };
    await extractRules([dec("a", "library_choice", "d2-a"), dec("b", "library_choice", "pi-track-a")], counting);
    expect(calls).toBe(0);
  });
  it("findTranscriptFiles is unaffected (filtering is per turn)", async () => {
    const root = mkdtempSync(join(tmpdir(), "rq-"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, "p", "a.jsonl"), "");
    expect(await findTranscriptFiles(root)).toHaveLength(1);
    rmSync(root, { recursive: true, force: true });
  });
});
