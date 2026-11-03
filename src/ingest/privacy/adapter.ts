/**
 * Adapter: Track A's parsed transcript `Turn` → Track C's local `TranscriptTurn`.
 *
 * Track A's type lives in the pi-track-a worktree (src/ingest/claudeTranscripts.ts), so it is
 * mirrored structurally here (`TrackATurn`) instead of imported. Keep the two in sync until a
 * canonical type lands in src/shared/schema.ts.
 *
 * Mapping rules (privacy-first, data minimizing):
 *  - Track A turns are record-level (text + toolUses + toolResults together); ours are flat.
 *  - A user record with toolResults → ONE `tool_result` turn with empty text. Result content
 *    and permission details are never carried over (only a `permissionReject` flag); slice drops these turns anyway.
 *  - A user record that is not human (isHuman false, no tool results: system reminders,
 *    slash-command echoes, hook output) is dropped, never treated as user intent.
 *  - An assistant record → ONE `assistant` turn. If it has tool uses, `toolUse` is the
 *    AskUserQuestion call if present (and `isQuestion` is set, with the question strings as
 *    text), otherwise the LAST tool use (the action closest to whatever the user says next).
 *  - Records with no usable content are dropped.
 *  - `index` is the position in the output; call once per session (see `adaptSessions`).
 */
import { tildify } from "./paths.js";
import type { TranscriptTurn } from "./types.js";

export interface TrackAToolUse {
  id: string;
  name: string;
  input: unknown;
}

export interface TrackAToolResult {
  toolUseId: string;
  isError: boolean;
  content?: string;
  permission?: { decision: "accept" | "reject"; source: string };
}

export interface TrackATurn {
  sessionId: string;
  uuid: string;
  timestamp: string;
  role: "user" | "assistant";
  text: string;
  toolUses: TrackAToolUse[];
  toolResults: TrackAToolResult[];
  isHuman: boolean;
  cwd: string;
  repo: string;
}

const ASK_TOOL = "AskUserQuestion";

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Question strings from an AskUserQuestion input ({ questions: [{ question }] }). */
function askText(input: Record<string, unknown> | undefined): string {
  const qs = input?.questions;
  if (!Array.isArray(qs)) return "";
  return qs
    .map((q) => asRecord(q)?.question)
    .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
    .join("\n");
}

const KEPT_INPUT_KEYS = ["file_path", "path", "notebook_path", "url", "command", "description"] as const;

/** Minimal allow-listed copy of a tool input. Never Write content or Edit old/new strings. */
function safeInput(name: string, input: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of KEPT_INPUT_KEYS) if (typeof input[k] === "string") out[k] = input[k];
  if (name === ASK_TOOL && Array.isArray(input.questions)) {
    out.questions = input.questions
      .map((q) => asRecord(q)?.question)
      .filter((q): q is string => typeof q === "string")
      .map((question) => ({ question }));
  }
  return out;
}

function s(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function adaptTurns(turns: readonly TrackATurn[]): TranscriptTurn[] {
  const out: TranscriptTurn[] = [];
  for (const t of Array.isArray(turns) ? turns : []) {
    if (!t || typeof t !== "object") continue;
    const timestamp = s(t.timestamp) ? t.timestamp : undefined;
    const cwd = s(t.cwd).trim() ? tildify(t.cwd) : "";
    const repo = s(t.repo).trim() ? t.repo : "";
    const base = {
      ...(timestamp ? { timestamp } : {}),
      ...(cwd ? { cwd } : {}),
      ...(repo ? { repo } : {}),
    };
    const toolUses = (Array.isArray(t.toolUses) ? t.toolUses : []).filter(
      (u: TrackAToolUse) => !!u && typeof u === "object" && typeof u.name === "string",
    );
    const toolResults = Array.isArray(t.toolResults) ? t.toolResults : [];
    const rawText = s(t.text);

    if (t.role === "user") {
      if (toolResults.length > 0) {
        const rejected = toolResults.some((r: TrackAToolResult) => !!r && typeof r === "object" && r.permission?.decision === "reject");
        out.push({ index: out.length, role: "tool_result", text: "", ...(rejected ? { permissionReject: true } : {}), ...base });
      } else if (t.isHuman && rawText.trim().length > 0) {
        out.push({ index: out.length, role: "user", text: rawText, ...base });
      }
      continue;
    }

    if (t.role !== "assistant") continue;
    const ask = toolUses.find((u: TrackAToolUse) => u.name === ASK_TOOL);
    const chosen = ask ?? toolUses[toolUses.length - 1];
    let text = rawText;
    if (ask && text.trim().length === 0) text = askText(asRecord(ask.input));
    if (!chosen && text.trim().length === 0) continue;

    const turn: TranscriptTurn = { index: out.length, role: "assistant", text, ...base };
    if (chosen) {
      const input = asRecord(chosen.input);
      const safe = safeInput(chosen.name, input);
      turn.toolUse = safe ? { name: chosen.name, input: safe } : { name: chosen.name };
    }
    if (ask) turn.isQuestion = true;
    out.push(turn);
  }
  return out;
}

/** Group by sessionId (first-seen order) and adapt each session independently. */
export function adaptSessions(turns: readonly TrackATurn[]): Map<string, TranscriptTurn[]> {
  const groups = new Map<string, TrackATurn[]>();
  for (const t of Array.isArray(turns) ? turns : []) {
    if (!t || typeof t !== "object") continue;
    const g = groups.get(t.sessionId);
    if (g) g.push(t);
    else groups.set(t.sessionId, [t]);
  }
  return new Map([...groups].map(([id, g]) => [id, adaptTurns(g)]));
}
