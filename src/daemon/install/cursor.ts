import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Cursor hook events personify subscribes to.
 * Commands are always `personify-hook cursor <eventName>`.
 */
export const CURSOR_HOOK_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "preToolUse",
  "postToolUse",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "beforeReadFile",
  "afterFileEdit",
  "preCompact",
  "stop",
  "afterAgentResponse",
] as const;

export type CursorHookEvent = (typeof CURSOR_HOOK_EVENTS)[number];

const PERSONIFY_RE = /\bpersonify-hook\s+cursor\b/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function personifyCommand(event: string): string {
  return `personify-hook cursor ${event}`;
}

export function backupPath(hooksPath: string): string {
  return `${hooksPath}.personify.bak`;
}

function isPersonify(entry: unknown): boolean {
  return isObj(entry) && typeof entry.command === "string" && PERSONIFY_RE.test(entry.command);
}

function asHookList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.slice();
  if (isObj(value) && typeof value.command === "string") return [value];
  return [];
}

function readHooksFile(hooksPath: string): Record<string, unknown> {
  if (!existsSync(hooksPath)) return { version: 1, hooks: {} };
  const raw = readFileSync(hooksPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isObj(parsed)) throw new Error(`invalid hooks.json: ${hooksPath}`);
  return parsed;
}

function writeHooksFile(hooksPath: string, doc: Record<string, unknown>): void {
  mkdirSync(dirname(hooksPath), { recursive: true });
  writeFileSync(hooksPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

function hooksMap(doc: Record<string, unknown>): Record<string, unknown> {
  if (!isObj(doc.hooks)) doc.hooks = {};
  return doc.hooks as Record<string, unknown>;
}

/**
 * Merge personify command hooks into `hooksPath` (version 1), keeping any
 * existing entries. Backs up the original once to `<file>.personify.bak`.
 *
 * Callers must pass an explicit path. Tests must use a temp file — never
 * the real ~/.cursor/hooks.json.
 */
export function install(hooksPath: string): void {
  if (!hooksPath) throw new Error("hooksPath is required");
  const existed = existsSync(hooksPath);
  const doc = readHooksFile(hooksPath);
  doc.version = 1;
  const hooks = hooksMap(doc);

  for (const event of CURSOR_HOOK_EVENTS) {
    const list = asHookList(hooks[event]);
    if (!list.some(isPersonify)) {
      list.push({ command: personifyCommand(event) });
    }
    hooks[event] = list;
  }

  if (existed) {
    const bak = backupPath(hooksPath);
    if (!existsSync(bak)) copyFileSync(hooksPath, bak);
  }
  writeHooksFile(hooksPath, doc);
}

/**
 * Remove personify-hook cursor entries from `hooksPath`. Leaves every other
 * hook untouched. No-op if the file is missing.
 */
export function uninstall(hooksPath: string): void {
  if (!hooksPath) throw new Error("hooksPath is required");
  if (!existsSync(hooksPath)) return;

  const doc = readHooksFile(hooksPath);
  const hooks = hooksMap(doc);
  for (const key of Object.keys(hooks)) {
    const list = hooks[key];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((entry) => !isPersonify(entry));
    if (kept.length > 0) hooks[key] = kept;
    else delete hooks[key];
  }
  writeHooksFile(hooksPath, doc);
}
