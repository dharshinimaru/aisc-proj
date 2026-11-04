import { describe, expect, it, vi } from "vitest";
import { handleEvent } from "../src/daemon/server.js";
import {
  MAX_QUESTION_CHARS,
  NOTIFY_TITLE,
  buildInboxRecord,
  cleanQuestion,
  escalate,
  slackNotify,
  type Notifier,
} from "../src/daemon/escalate.js";
import { openStore } from "../src/daemon/store.js";
import type { EngineHandle } from "../src/daemon/engine.js";
import type { AgentEvent, UserSettings } from "../src/shared/schema.js";

const SID = "sess-esc-1";
const STOP = { session_id: SID, cwd: "/Users/someone/projects/demo", hook_event_name: "Stop", stop_hook_active: false };
const req = (nativeEvent: string, payload: unknown) => ({ agent: "claude_code" as const, nativeEvent, payload });
const event = { id: "e1", agent: "claude_code", kind: "stop", sessionId: SID, timestamp: "", cwd: "/x/demo", repo: "demo" } as AgentEvent;

function recorder() {
  const calls = { desktop: [] as Array<[string, string]>, slack: [] as Array<[string, string]> };
  const notifier: Notifier = {
    desktop: async (t, m) => void calls.desktop.push([t, m]),
    slack: async (u, t) => void calls.slack.push([u, t]),
  };
  return { calls, notifier };
}
const settings = (escalation: UserSettings["escalation"]): UserSettings => ({
  userId: "u1",
  confidenceThreshold: 0.9,
  preferAskOverGuess: true,
  redLines: [],
  escalation,
  shareAnonymousDecisions: false,
  includedRepos: [],
});
const escalating: EngineHandle = async () => ({ action: "escalate", question: "Drop the users table?", decisionId: "dec-1" });
const flush = () => new Promise((r) => setTimeout(r, 10));

describe("inbox store", () => {
  it("inserts, lists, dedupes by id, and resolves", () => {
    const store = openStore(":memory:");
    const rec = buildInboxRecord({ action: "escalate", question: "q?", decisionId: "d1" }, event);
    expect(store.insertInbox(rec)).toBe(true);
    expect(store.insertInbox(rec)).toBe(false);
    expect(store.listInbox()).toEqual([rec]);
    expect(store.listInbox({ status: "open" })).toHaveLength(1);
    expect(store.resolveInbox("d1", "answered")).toBe(true);
    expect(store.resolveInbox("d1", "dismissed")).toBe(false); // already resolved
    expect(store.listInbox({ status: "open" })).toEqual([]);
    const [done] = store.listInbox({ status: "answered" });
    expect(done?.resolvedAt).toBeTruthy();
    expect(store.resolveInbox("missing", "answered")).toBe(false);
    store.close();
  });

  it("stores only the cleaned question, never anything resembling a payload", () => {
    const rec = buildInboxRecord({ action: "escalate", question: "a\u0007b\n\nc", decisionId: "d2" }, event);
    expect(rec.question).toBe("a b c");
    expect(Object.keys(rec).sort()).toEqual(["agent", "createdAt", "decisionId", "id", "question", "repo", "sessionId", "status"]);
  });
});

describe("cleanQuestion", () => {
  it("caps length and tolerates non-strings", () => {
    const out = cleanQuestion("x".repeat(1000));
    expect(out.length).toBe(MAX_QUESTION_CHARS);
    expect(out.endsWith("…")).toBe(true);
    expect(cleanQuestion(undefined)).toBe("");
    expect(cleanQuestion(42)).toBe("");
  });
});

describe("escalation via handleEvent", () => {
  it("writes an inbox record and sends a desktop notification", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    const res = await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    expect(res).toEqual({ exitCode: 0 }); // agent not blocked; user is pinged
    await flush();
    const [rec] = store.listInbox();
    expect(rec).toMatchObject({ id: "dec-1", sessionId: SID, agent: "claude_code", repo: "demo", question: "Drop the users table?", status: "open" });
    expect(calls.desktop).toEqual([[NOTIFY_TITLE, "Drop the users table? (demo)"]]);
    expect(calls.slack).toEqual([]);
  });

  it("does not notify twice for the same decision", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    await flush();
    expect(store.listInbox()).toHaveLength(1);
    expect(calls.desktop).toHaveLength(1);
  });

  it("sends Slack when a webhook is configured, and respects desktop=false", async () => {
    const store = openStore(":memory:");
    store.saveSettings(settings({ desktop: false, slackWebhookUrl: "https://hooks.slack.com/services/T/B/x" }));
    const { calls, notifier } = recorder();
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    await flush();
    expect(calls.desktop).toEqual([]);
    expect(calls.slack).toHaveLength(1);
    expect(calls.slack[0]![0]).toBe("https://hooks.slack.com/services/T/B/x");
    expect(calls.slack[0]![1]).toContain("Drop the users table?");
  });

  it("does not notify for non-escalate actions", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    const engine: EngineHandle = async () => ({ action: "answer", answer: "yes", decisionId: "d3" });
    await handleEvent(req("Stop", STOP), store, { engine, notifier });
    await flush();
    expect(store.listInbox()).toEqual([]);
    expect(calls.desktop).toEqual([]);
  });

  it("is not delayed by a slow or failing notifier", async () => {
    const store = openStore(":memory:");
    const slow: Notifier = { desktop: () => new Promise(() => undefined), slack: async () => undefined };
    const t0 = Date.now();
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier: slow });
    expect(Date.now() - t0).toBeLessThan(200);

    const store2 = openStore(":memory:");
    const bad: Notifier = { desktop: async () => { throw new Error("no osascript"); }, slack: async () => undefined };
    expect(await handleEvent(req("Stop", STOP), store2, { engine: escalating, notifier: bad })).toEqual({ exitCode: 0 });
    await flush();
    expect(store2.listInbox()).toHaveLength(1);
  });

  it("still notifies when the inbox write fails, and never throws", async () => {
    const store = openStore(":memory:");
    const broken = { ...store, insertInbox: () => { throw new Error("disk"); } };
    const { calls, notifier } = recorder();
    const logs: string[] = [];
    expect(await handleEvent(req("Stop", STOP), broken, { engine: escalating, notifier, log: (m) => logs.push(m) })).toEqual({ exitCode: 0 });
    await flush();
    expect(calls.desktop).toHaveLength(1);
    expect(logs).toEqual(["inbox write failed: disk"]);
  });

  it("works without a store (notify only)", async () => {
    const { calls, notifier } = recorder();
    await handleEvent(req("Stop", STOP), undefined, { engine: escalating, notifier });
    await flush();
    expect(calls.desktop).toHaveLength(1);
  });

  it("ignores an escalation with no decisionId", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    await escalate({ action: "escalate", question: "q", decisionId: "" }, event, store, { notifier });
    expect(store.listInbox()).toEqual([]);
    expect(calls.desktop).toEqual([]);
  });
});

describe("slackNotify", () => {
  it("refuses non-https URLs without making a request", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    await slackNotify("http://hooks.example.com/x", "hi");
    await slackNotify("file:///etc/passwd", "hi");
    expect(f).not.toHaveBeenCalled();
    f.mockRestore();
  });

  it("posts JSON {text} to https URLs and swallows network errors", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    await slackNotify("https://hooks.slack.com/services/a", "hello");
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://hooks.slack.com/services/a");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ text: "hello" });
    f.mockRejectedValue(new Error("offline"));
    await expect(slackNotify("https://hooks.slack.com/services/a", "x")).resolves.toBeUndefined();
    f.mockRestore();
  });
});
