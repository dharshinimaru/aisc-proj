/**
 * Escalation (Track B): when the engine returns `escalate`, record it in the
 * inbox and tell the user. Notifications are best-effort and must never delay
 * or break the hook response.
 *
 * Privacy: the inbox/notification text is the agent's question only, with control
 * characters stripped and length capped. Never prompt text or code.
 */
import { execFile } from "node:child_process";
import type { AgentEvent, HookAction, UserSettings } from "../shared/schema.js";
import type { InboxRecord, Store } from "./store.js";

export const MAX_QUESTION_CHARS = 280;
export const NOTIFY_TITLE = "personify: your input is needed";
const SLACK_TIMEOUT_MS = 3000;
const OSASCRIPT_TIMEOUT_MS = 3000;

export interface Notifier {
  desktop(title: string, message: string): Promise<void>;
  slack(webhookUrl: string, text: string): Promise<void>;
}

type EscalateAction = Extract<HookAction, { action: "escalate" }>;

/** Strip control characters, collapse whitespace, cap length. */
export function cleanQuestion(q: unknown): string {
  const s = typeof q === "string" ? q : "";
  // eslint-disable-next-line no-control-regex
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > MAX_QUESTION_CHARS ? flat.slice(0, MAX_QUESTION_CHARS - 1) + "…" : flat;
}

/** macOS notification. The text is passed as argv, never interpolated into the script. */
export function desktopNotify(title: string, message: string): Promise<void> {
  if (process.platform !== "darwin") return Promise.resolve();
  return new Promise((resolve) => {
    try {
      execFile(
        "osascript",
        [
          "-e", "on run argv",
          "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
          "-e", "end run",
          message,
          title,
        ],
        { timeout: OSASCRIPT_TIMEOUT_MS },
        () => resolve(), // errors ignored: notification is best-effort
      );
    } catch {
      resolve();
    }
  });
}

/** Slack incoming webhook. https only; errors ignored. */
export async function slackNotify(webhookUrl: string, text: string): Promise<void> {
  try {
    if (!/^https:\/\//i.test(webhookUrl)) return;
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
  } catch {
    // ignore
  }
}

export const defaultNotifier: Notifier = { desktop: desktopNotify, slack: slackNotify };

export interface EscalateDeps {
  notifier?: Notifier;
  log?: (msg: string) => void;
}

export function buildInboxRecord(action: EscalateAction, event: AgentEvent, now = new Date()): InboxRecord {
  const rec: InboxRecord = {
    id: action.decisionId,
    decisionId: action.decisionId,
    sessionId: event.sessionId,
    agent: event.agent,
    question: cleanQuestion(action.question),
    status: "open",
    createdAt: now.toISOString(),
  };
  if (event.repo) rec.repo = event.repo;
  return rec;
}

function loadSettings(store: Store): UserSettings | undefined {
  try {
    return store.getSettings();
  } catch {
    return undefined;
  }
}

/**
 * Persist the escalation and fire notifications. Never throws. Returns a promise that
 * settles when notifications finish; callers must NOT await it on the hook path.
 * A decision already in the inbox is not notified again.
 */
export function escalate(
  action: EscalateAction,
  event: AgentEvent,
  store: Store | undefined,
  deps: EscalateDeps = {},
): Promise<void> {
  try {
    if (!action.decisionId) return Promise.resolve();
    const rec = buildInboxRecord(action, event);
    if (store) {
      let inserted = false;
      try {
        inserted = store.insertInbox(rec);
      } catch (e) {
        deps.log?.(`inbox write failed: ${(e as Error).message}`);
        inserted = true; // still tell the user even if we could not persist
      }
      if (!inserted) return Promise.resolve();
    }

    const settings = store ? loadSettings(store) : undefined;
    const desktop = settings ? settings.escalation?.desktop !== false : true;
    const slackUrl = settings?.escalation?.slackWebhookUrl;
    const notifier = deps.notifier ?? defaultNotifier;
    const where = rec.repo ? ` (${rec.repo})` : "";
    const body = `${rec.question || "An agent is waiting for your decision."}${where}`;

    const jobs: Promise<void>[] = [];
    if (desktop) jobs.push(safe(() => notifier.desktop(NOTIFY_TITLE, body), deps.log, "desktop"));
    if (slackUrl) jobs.push(safe(() => notifier.slack(slackUrl, `*${NOTIFY_TITLE}*\n${body}`), deps.log, "slack"));
    return Promise.all(jobs).then(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

async function safe(fn: () => Promise<void>, log: ((m: string) => void) | undefined, what: string): Promise<void> {
  try {
    await fn();
  } catch {
    log?.(`${what} notification failed`);
  }
}
