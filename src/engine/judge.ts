/**
 * Haiku judge: do two short redacted descriptions express the same intent?
 * Only the two strings are sent. Never throws.
 */
import { MODELS, parseJsonLoose, type LlmClient } from "./llm.js";

const SYSTEM = `You compare two short descriptions of what a developer wanted a coding agent to do instead of its proposal. Say whether they express the same intent (same action/direction, wording may differ).
Return ONLY JSON: {"verdict": "same" | "different"}.`;

export type JudgeVerdict = "same" | "different" | "error";
export type Judge = (predicted: string, actual: string) => Promise<JudgeVerdict>;

export async function judgeSameIntent(llm: LlmClient, predicted: string, actual: string): Promise<JudgeVerdict> {
  try {
    const text = await llm.complete({
      model: MODELS.haiku,
      system: SYSTEM,
      user: JSON.stringify({ predicted: predicted.slice(0, 200), actual: actual.slice(0, 200) }),
      maxTokens: 50,
    });
    const p = parseJsonLoose(text);
    const v = p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>).verdict : undefined;
    return v === "same" || v === "different" ? v : "error";
  } catch {
    return "error";
  }
}
