/**
 * Slice step of the privacy pipeline (slice -> redact -> extract).
 *
 * Keeps only the turns that carry user intent:
 *   (a) user turns                                   -> "user_message"
 *   (b) assistant turns that are questions to user   -> "agent_question"
 *   (c) the assistant action right before a user correction
 *                                                    -> "agent_action_before_correction"
 * Everything else (tool results, narration, other tool use) is dropped.
 *
 * Every emitted text has fenced code blocks replaced by "[code omitted]", is
 * redacted, and is truncated. Pure function: no I/O, input is not mutated.
 */

import { tildify } from "./paths.js";
import { redactText } from "./redact.js";
import { summarizeCode, summarizeText } from "./summarize.js";
import type { SlicedTurn, TranscriptTurn } from "./types.js";

export const MAX_USER_CHARS = 2000;
export const MAX_AGENT_CHARS = 500;
const ACTION_FALLBACK_CHARS = 200;
const TARGET_CHARS = 120;
/** Only the start of a user turn is inspected for correction phrases. */
const CORRECTION_WINDOW = 300;
const CODE_PLACEHOLDER = "[code omitted]";

/**
 * Correction phrases, matched against the start of a user turn (case-insensitive).
 * Each is word-bounded; negative lookaheads exclude common non-corrections
 * ("no problem", "no worries", "nothing", "don't forget", "stop by").
 */
export const CORRECTION_PATTERNS: readonly RegExp[] = [
  // Leading "no" / "nope" / "nah" (not "no problem", "no worries", "no need", "no idea", ...)
  /^\W*(?:no|nope|nah)\b(?!\s+(?:problem|problems|worries|worry|rush|need|idea|thanks|thank|doubt|prob|hurry|issue|issues|errors?)\b)/i,
  // Prohibitions: "don't use X" (not "don't forget / worry / hesitate / mind")
  /\b(?:don'?t|do not|dont)\s+(?!forget\b|worry\b|hesitate\b|mind\b|be afraid\b)\w/i,
  // "stop" as a command (not "stop by", "stop the server" is still a correction-ish; keep simple)
  /\bstop\b(?!\s+by\b)/i,
  /\b(?:wrong|incorrect|mistake)\b/i,
  /\binstead\b/i,
  /\bactually\b/i,
  /\b(?:revert|undo|roll\s?back)\b/i,
  /\bnot what i\b/i,
  /\bi\s+(?:said|told you|asked for|meant|wanted)\b/i,
  /\b(?:that|this|it)(?:'s| is|'s not| isn'?t)\s+not\b|\b(?:that|this|it) isn'?t\b/i,
  /\b(?:you )?shouldn'?t have\b|\byou should(?: not|n'?t)\b/i,
  /\bwhy (?:did|are) you\b/i,
];

export function looksLikeCorrection(text: string): boolean {
  const head = scrub(str(text)).trim().slice(0, CORRECTION_WINDOW);
  if (!head) return false;
  return CORRECTION_PATTERNS.some((re) => re.test(head));
}

/** Replace fenced code blocks (including an unterminated trailing fence) with a placeholder. */
export function stripCode(text: string): string {
  return text
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[`~]*[ \t]*(?=\n|$)|$)/g, `$1${CODE_PLACEHOLDER}`)
    .replace(/```[\s\S]*?```/g, CODE_PLACEHOLDER);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Inline code spans that look like code (long, or containing ( ) = ; { }) become a placeholder. */
function stripInlineCode(text: string): string {
  return text.replace(/(?<!`)`([^`\n]+)`(?!`)/g, (m, inner: string) =>
    inner.length > 20 || /[()=;{}]/.test(inner) ? CODE_PLACEHOLDER : m,
  );
}

/** Fences + inline code spans + indented blocks removed, then redacted. */
function scrub(text: string): string {
  return redactText(summarizeText(stripInlineCode(stripCode(text))));
}

/** strip code -> redact -> trim -> truncate. */
function clean(text: string, max: number): string {
  return truncate(scrub(text).trim(), max);
}

function isQuestionTurn(t: TranscriptTurn): boolean {
  if (t.role !== "assistant") return false;
  if (t.isQuestion === true || t.toolUse?.name === "AskUserQuestion") return true;
  const lines = scrub(str(t.text))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const last = lines[lines.length - 1];
  return last !== undefined && /\?[\s"'`)*_\]]*$/.test(last);
}

const PATH_KEYS = ["file_path", "path", "notebook_path"] as const;

/** One-line description of an assistant action. Never includes raw commands, text, or tool payloads. */
function describeAction(t: TranscriptTurn): string {
  if (t.toolUse && typeof t.toolUse === "object") {
    const name = str(t.toolUse.name) || "tool";
    const input = t.toolUse.input && typeof t.toolUse.input === "object" ? t.toolUse.input : {};
    if (name === "Bash") {
      const desc = str(input.description).trim();
      const body = desc ? desc : str(input.command).trim() ? summarizeCode(str(input.command), { language: "sh" }) : "";
      const target = scrub(body).split("\n")[0]!.trim().slice(0, TARGET_CHARS);
      return target ? `Bash: ${target}` : "Bash";
    }
    for (const key of PATH_KEYS) {
      const v = tildify(str(input[key]).trim());
      if (v) return `${name} ${scrub(v).split("\n")[0]!.trim().slice(0, TARGET_CHARS)}`;
    }
    return name;
  }
  return scrub(str(t.text)).replace(/\s+/g, " ").trim().slice(0, ACTION_FALLBACK_CHARS);
}

export function sliceTurns(turns: TranscriptTurn[]): SlicedTurn[] {
  const list = Array.isArray(turns) ? turns : [];
  const ordered = list
    .filter((t): t is TranscriptTurn => !!t && typeof t === "object")
    .map((t, i) => (typeof t.index === "number" && Number.isFinite(t.index) ? t : { ...t, index: i }))
    .sort((a, b) => a.index - b.index);
  const out = new Map<number, SlicedTurn>();

  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!;

    if (t.role === "user") {
      const text = clean(str(t.text), MAX_USER_CHARS);
      if (text) out.set(t.index, { index: t.index, kind: "user_message", text });
      continue;
    }

    if (t.role === "assistant" && isQuestionTurn(t)) {
      const body = str(t.text).trim() ? str(t.text) : describeAction(t);
      const text = clean(body, MAX_AGENT_CHARS);
      if (text) out.set(t.index, { index: t.index, kind: "agent_question", text });
    }
  }

  // (c) the assistant action immediately before a user correction (textual, or a permission reject).
  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!;
    const isCorrection =
      t.role === "user"
        ? looksLikeCorrection(str(t.text))
        : t.role === "tool_result" && t.permissionReject === true;
    if (!isCorrection) continue;
    let j = i - 1;
    while (j >= 0 && ordered[j]!.role === "tool_result") j--;
    const prev = ordered[j];
    if (!prev || prev.role !== "assistant" || out.has(prev.index)) continue;
    const text = clean(describeAction(prev), MAX_AGENT_CHARS);
    if (text) out.set(prev.index, { index: prev.index, kind: "agent_action_before_correction", text });
  }

  return [...out.values()].sort((a, b) => a.index - b.index);
}
