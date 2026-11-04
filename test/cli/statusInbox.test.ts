import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { inboxLines } from "../../src/cli/inbox.js";
import { ensureShadowMode } from "../../src/cli/init.js";
import { statusLines } from "../../src/cli/status.js";
import { openStore } from "../../src/daemon/store.js";
import type { Decision } from "../../src/shared/schema.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const down: DaemonControl = { isUp: async () => false, start: async () => ({ started: false }), stop: async () => ({ stopped: false }) };
const up: DaemonControl = { ...down, isUp: async () => true };

const dec = (id: string, over: Partial<Decision> = {}): Decision => ({
  id, userId: "local", timestamp: "2026-03-01T10:00:00Z", source: "live", type: "scope",
  context: { stack: [], phase: "unknown" }, options: [], proposed: "add a cache layer", outcome: { status: "pending" }, ...over,
});

describe("status", () => {
  it("is read-only and does not create a database when nothing is set up", async () => {
    t = tempHome();
    const out = (await statusLines(t.env, down)).join("\n");
    expect(out).toContain("Nothing learned yet");
    expect(out).toContain("not running");
    const { existsSync } = await import("node:fs");
    expect(existsSync(t.env.dbPath)).toBe(false);
  });

  it("shows rules, shadow mode for every type, red lines, and no accuracy claims", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "credential_access" }, { kind: "action", action: "force_push" }], escalation: { desktop: true }, shareAnonymousDecisions: false, includedRepos: ["/r"] });
    store.upsertRule({ id: "r1", text: "x", decisionType: "scope", scope: { kind: "global" }, timesSeen: 3, strength: "strong", lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: true, active: true });
    store.upsertDecision(dec("d1", { source: "history" }));
    store.close();
    const out = (await statusLines(t.env, up)).join("\n");
    expect(out).toContain("running on 127.0.0.1");
    expect(out).toContain("1 rule: 1 strong");
    expect(out.match(/SHADOW/g)).toHaveLength(6);
    expect(out).toContain("credential access (always on), force push");
    expect(out).not.toMatch(/accura|\d+%/i);
  });

  it("labels any live agreement as early and shows its sample size", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    store.upsertAutonomy({ decisionType: "scope", mode: "shadow", sampleSize: 8, liveAccuracy: 0.75 });
    store.close();
    expect((await statusLines(t.env, down)).join("\n")).toMatch(/live agreement 75% over 8 checks \(early, not validated\)/);
  });
});

describe("inbox", () => {
  it("says so when empty or unset", () => {
    t = tempHome();
    expect(inboxLines(t.env).join("\n")).toContain("Run `personify init`");
  });

  it("separates waiting, answered, shadow, and drift; ignores history", () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    store.upsertDecision(dec("hist", { source: "history", chosen: "ok", chosenBy: "user" }));
    store.upsertDecision(dec("wait", { proposed: "delete the migrations folder" }));
    store.upsertDecision(dec("auto", { chosen: "use the stdlib", chosenBy: "model_auto" }));
    store.upsertDecision(dec("shadow", { chosen: "skip tests", chosenBy: "model_shadow" }));
    store.insertDriftEvent({ id: "dr", taskId: "t", sessionId: "s", step: 3, score: 0.2, summary: "started refactoring unrelated module", action: "redirected", timestamp: "2026-03-02T00:00:00Z", userVerdict: "real_drift" });
    store.close();
    const out = inboxLines(t.env).join("\n");
    expect(out).toMatch(/Waiting for you \(1\)[\s\S]*delete the migrations folder/);
    expect(out).toMatch(/Answered for you \(1\)[\s\S]*use the stdlib/);
    expect(out).toMatch(/Would have answered[^\n]*\(1\)[\s\S]*skip tests/);
    expect(out).toMatch(/Drift caught \(1\)[\s\S]*redirected: started refactoring/);
    expect(out).toContain("[real drift]");
    expect(out).not.toContain("hist");
  });
});
