import type { EngineInput, RawScore } from "../../shared/decision.js";

/** A verified preference is "strong" at this support with zero contradictions. */
export const STRONG_SUPPORT = 8;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (text: string, option: string) => new RegExp(`(?<![\\w])${escape(option)}(?![\\w])`, "i").test(text);

/**
 * Answers every question without a model call when each one is a `choice` question and exactly one declared
 * option is named by strong verified preferences (no strong preference names a different option).
 * Confidence is the preference's own evidence, (support+1)/(support+2), not an invented number. Returns null otherwise.
 * Limitation: preferences are free text, so matching is by whole-word option label.
 */
export function answerFromStrongPreferences(input: EngineInput): { raw: Record<string, RawScore>; used: string[] } | null {
  const strong = (input.userState?.preferences ?? []).filter((p) => p.verified && p.support >= STRONG_SUPPORT && p.contradictions === 0);
  if (strong.length === 0) return null;
  const raw: Record<string, RawScore> = {};
  const used = new Set<string>();
  for (const [name, q] of Object.entries(input.questions)) {
    if (q.type !== "choice") return null;
    const hits = new Map<string, { support: number; texts: string[] }>();
    for (const p of strong) {
      for (const opt of q.options.filter((o) => mentions(p.text, o))) {
        const h = hits.get(opt) ?? { support: 0, texts: [] };
        h.support = Math.max(h.support, p.support);
        h.texts.push(p.text);
        hits.set(opt, h);
      }
    }
    if (hits.size !== 1) return null; // none or conflicting
    const [[option, h]] = [...hits.entries()] as [[string, { support: number; texts: string[] }]];
    const pTop = (h.support + 1) / (h.support + 2);
    raw[name] = {
      type: "choice",
      distribution: Object.fromEntries(q.options.map((o) => [o, o === option ? pTop : (1 - pTop) / (q.options.length - 1)])),
    };
    h.texts.forEach((t) => used.add(t));
  }
  return { raw, used: [...used] };
}
