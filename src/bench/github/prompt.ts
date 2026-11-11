/** Prompts for the frontier-LLM predictors (a) and (d). Both share one engine prompt. */
import type { UserStateSnapshot } from "../../shared/decision.js";
import type { PrFeatures, ReviewEvent } from "./types.js";

export const SYSTEM = `You forecast how one specific GitHub reviewer will respond to a pull request.
You are given their past reviews (oldest first), each with the PR's features and their verdict, then a new PR.
Each past review is labelled APPROVED, or NOT_APPROVED when the reviewer did not approve that round (they requested changes, or left comments that led to further changes before they approved).
Estimate the probability that this reviewer approves the new PR this round (APPROVED rather than NOT_APPROVED).
Base the estimate on this reviewer's own behaviour. Answer with only a JSON object: {"p_approve": <number between 0 and 1>}`;

/**
 * Replace lone UTF-16 surrogates (from older collected data truncated mid-emoji) with U+FFFD. The API
 * rejects them as invalid JSON. A no-op, byte for byte, on well-formed text, so cached prompts keep their keys.
 */
export function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

function features(p: PrFeatures, summaryMax: number): string {
  const cps = Array.from(p.summary);
  const sum = cps.length > summaryMax ? `${cps.slice(0, summaryMax - 1).join("")}…` : p.summary;
  return [
    `${p.repo}#${p.number} "${p.title}"`,
    `+${p.additions}/-${p.deletions}, ${p.changedFiles} files`,
    `author: ${p.authorAssociation}`,
    p.labels.length ? `labels: ${p.labels.join(", ")}` : "labels: none",
    sum ? `desc: ${sum}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}

export function buildUserPrompt(
  history: ReviewEvent[],
  target: PrFeatures,
  userState: UserStateSnapshot | null = null,
): string {
  const parts: string[] = [];
  if (history.length === 0) parts.push("Past reviews by this reviewer: none available.");
  else {
    parts.push(`Past reviews by this reviewer (${history.length}, oldest first):`);
    for (const e of history) {
      parts.push(`- [${e.ts.slice(0, 10)}] ${features(e.pr, 100)} => ${e.label === "approved" ? "APPROVED" : "NOT_APPROVED"}`);
    }
  }
  const verified = userState?.preferences.filter((p) => p.verified) ?? [];
  if (verified.length > 0) {
    parts.push("", "Verified patterns in this reviewer's behaviour (confirmed by repeat outcomes):");
    for (const p of verified) parts.push(`- ${p.text} (held ${p.support}x, contradicted ${p.contradictions}x)`);
  }
  parts.push("", "New PR:", features(target, 280), "", 'Respond with {"p_approve": <0..1>}.');
  return wellFormed(parts.join("\n"));
}

/** Pull P(approve) out of model text. null when nothing usable. */
export function parsePApprove(text: string, parseJson: (t: string) => unknown): number | null {
  const j = parseJson(text) as { p_approve?: unknown } | undefined;
  const v = typeof j?.p_approve === "number" ? j.p_approve : typeof j?.p_approve === "string" ? Number(j.p_approve) : NaN;
  if (Number.isFinite(v)) return Math.min(1, Math.max(0, v > 1 && v <= 100 ? v / 100 : v));
  return null;
}
