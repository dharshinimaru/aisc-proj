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

import { redactText } from "./redact.js";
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
  const head = stripCode(text).trim().slice(0, CORRECTION_WINDOW);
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

/** strip code -> redact -> trim -> truncate. */
function clean(text: string, max: number): string {
  return truncate(redactText(stripCode(text)).trim(), max);
}

function isQuestionTurn(t: TranscriptTurn): boolean {
  if (t.role !== "assistant") return false;
  if (t.isQuestion === true || t.toolUse?.name === "AskUserQuestion") return true;
  const lines = stripCode(t.text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const last = lines[lines.length - 1];
  return last !== undefined && /\?[\s"'`)*_\]]*$/.test(last);
}

const TARGET_KEYS = ["file_path", "path", "notebook_path", "command", "pattern", "url", "query", "description"] as const;

/** One-line description of an assistant action. Never includes full text or tool payloads. */
function describeAction(t: TranscriptTurn): string {
  if (t.toolUse) {
    const { name, input } = t.toolUse;
    let target = "";
    for (const key of TARGET_KEYS) {
      const v = input?.[key];
      if (typeof v === "string" && v.trim()) {
        target = stripCode(v).split("\n")[0]!.trim().slice(0, TARGET_CHARS);
        break;
      }
    }
    if (!target) return name;
    return name === "Bash" ? `Bash: ${target}` : `${name} ${target}`;
  }
  return stripCode(t.text ?? "").replace(/\s+/g, " ").trim().slice(0, ACTION_FALLBACK_CHARS);
}

export function sliceTurns(turns: TranscriptTurn[]): SlicedTurn[] {
  const ordered = [...turns].sort((a, b) => a.index - b.index);
  const out = new Map<number, SlicedTurn>();

  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!;

    if (t.role === "user") {
      const text = clean(t.text ?? "", MAX_USER_CHARS);
      if (text) out.set(t.index, { index: t.index, kind: "user_message", text });
      continue;
    }

    if (t.role === "assistant" && isQuestionTurn(t)) {
      const body = t.text?.trim() ? t.text : describeAction(t);
      const text = clean(body, MAX_AGENT_CHARS);
      if (text) out.set(t.index, { index: t.index, kind: "agent_question", text });
    }
  }

  // (c) the assistant action immediately before a user correction.
  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!;
    if (t.role !== "user" || !looksLikeCorrection(t.text ?? "")) continue;
    let j = i - 1;
    while (j >= 0 && ordered[j]!.role === "tool_result") j--;
    const prev = ordered[j];
    if (!prev || prev.role !== "assistant" || out.has(prev.index)) continue;
    const text = clean(describeAction(prev), MAX_AGENT_CHARS);
    if (text) out.set(prev.index, { index: prev.index, kind: "agent_action_before_correction", text });
  }

  return [...out.values()].sort((a, b) => a.index - b.index);
}
