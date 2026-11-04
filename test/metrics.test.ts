import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore, type Store } from "../src/daemon/store.js";
import { configureEngine, handle } from "../src/engine/index.js";
import { metricsSummary, overallMetrics, sessionMetrics, emptyMetrics } from "../src/engine/metrics.js";
import { rule, ev } from "./helpers/engineFixtures.js";

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metrics-"));
  store = openStore(join(dir, "t.db"));
  configureEngine({ store });
});
afterEach(() => {
  configureEngine(undefined);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const at = (sessionId: string, kind: Parameters<typeof ev>[0], extra = {}) =>
  ev(kind, { sessionId, timestamp: `2026-03-01T00:00:${String(n++).padStart(2, "0")}.000Z`, ...extra });
const prompt = (s: string, text: string) => handle(at(s, "prompt_submit"), { prompt: text });
const stop = (s: string, raw: unknown = {}) => handle(at(s, "stop"), raw);
const tool = (s: string, raw: unknown) => handle(at(s, "pre_tool", { tool: { name: "Read", input: {} } }), raw);

describe("metrics", () => {
  it("is empty for an empty store", () => {
    expect(overallMetrics(store)).toEqual(emptyMetrics());
    expect(sessionMetrics(store, "nope")).toEqual(emptyMetrics());
    expect(metricsSummary(store)).toEqual({ overall: emptyMetrics(), sessions: [] });
  });

  it("counts done-claims, blocks, objections with vs without a block, per session and overall", async () => {
    // Session A: claim blocked by done-check, follow-up stop, user objects.
    await prompt("A", "Build the onboarding flow");
    store.upsertRule(rule("v", { text: "Run the real flow end to end" }));
    await handle(at("A", "pre_tool", { tool: { name: "Edit", input: { file_path: "a.ts" } } }), { tool_name: "Edit", tool_input: {} });
    expect((await stop("A", { stop_hook_active: false })).action).toBe("deny");
    await stop("A", { stop_hook_active: true }); // follow-up: not a new claim
    await prompt("A", "no, that is wrong");
    // Session B: claim not blocked (session has no task), user accepts.
    await stop("B");
    await prompt("B", "looks good");
    // Session C: claim without a block, user objects; plus an ask-stop that is not a claim.
    await stop("C");
    await prompt("C", "wait, revert that");
    await stop("C", { last_assistant_message: "Which form should I use?" });
    // Session D: unlabeled claim.
    await stop("D");

    const all = overallMetrics(store);
    expect(all.doneClaims).toBe(4);
    expect(all.doneCheckBlocks).toBe(1);
    expect(all.objectionsAfterDoneClaim.withBlock).toEqual({ claims: 1, labeled: 1, objections: 1 });
    expect(all.objectionsAfterDoneClaim.withoutBlock).toEqual({ claims: 3, labeled: 2, objections: 1 });

    const a = sessionMetrics(store, "A");
    expect(a.doneClaims).toBe(1);
    expect(a.doneCheckBlocks).toBe(1);
    expect(a.objectionsAfterDoneClaim.withBlock.objections).toBe(1);
    expect(sessionMetrics(store, "B").objectionsAfterDoneClaim.withoutBlock).toEqual({ claims: 1, labeled: 1, objections: 0 });
    expect(sessionMetrics(store, "C").doneClaims).toBe(1);

    const sum = metricsSummary(store);
    expect(sum.overall).toEqual(all);
    expect(sum.sessions.map((s) => s.sessionId)).toEqual(["A", "B", "C", "D"]);
    expect(sum.sessions[0]).toMatchObject({ sessionId: "A", doneClaims: 1 });
  });

  it("counts credential escalations", async () => {
    await tool("A", { tool_name: "Read", tool_input: { file_path: "/h/.ssh/id_rsa" } });
    await tool("A", { tool_name: "Read", tool_input: { file_path: "/h/.env" } });
    await tool("B", { tool_name: "Read", tool_input: { file_path: "src/a.ts" } });
    expect(overallMetrics(store).credentialEscalations).toBe(2);
    expect(sessionMetrics(store, "A").credentialEscalations).toBe(2);
    expect(sessionMetrics(store, "B").credentialEscalations).toBe(0);
  });

  it("counts credential escalations from permission_request as well as pre_tool", async () => {
    await tool("A", { tool_name: "Read", tool_input: { file_path: "/h/.ssh/id_rsa" } });
    const perm = at("A", "permission_request", { tool: { name: "Bash", input: {} } });
    const a = await handle(perm, { tool_name: "Bash", tool_input: { command: "cat .env" } });
    expect(a.action).toBe("escalate");
    await handle(at("A", "permission_request", { tool: { name: "Bash", input: {} } }), { tool_name: "Bash", tool_input: { command: "ls" } });
    expect(sessionMetrics(store, "A").credentialEscalations).toBe(2);
    expect(overallMetrics(store).credentialEscalations).toBe(2);
  });

  it("counts labels for dist=0 records only", async () => {
    await tool("A", { tool_name: "Read", tool_input: { file_path: "a.ts" } });
    await tool("A", { tool_name: "Read", tool_input: { file_path: "b.ts" } });
    await tool("A", { tool_name: "Read", tool_input: { file_path: "c.ts" } });
    await prompt("A", "no, don't do that"); // 3 records labeled reject, only the last has dist=0
    await tool("A", { tool_name: "Read", tool_input: { file_path: "d.ts" } });
    await prompt("A", "looks good"); // accept, dist=0
    await tool("A", { tool_name: "Read", tool_input: { file_path: "e.ts" } });
    await prompt("A", "now please build a completely different settings page for me"); // noise
    await tool("A", { tool_name: "Read", tool_input: { file_path: "f.ts" } }); // unlabeled
    expect(sessionMetrics(store, "A").labels).toEqual({ accept: 1, reject: 1, noise: 1 });
    expect(overallMetrics(store).labels).toEqual({ accept: 1, reject: 1, noise: 1 });
  });

  it("returns zeros if the store is closed", () => {
    store.close();
    expect(overallMetrics(store)).toEqual(emptyMetrics());
    store = openStore(":memory:"); // so afterEach can close
  });
});
