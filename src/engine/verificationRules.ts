/**
 * Complaint patterns → verification rules (done_ness).
 *
 * Source: the user's labeled RESULT-objections (the user reacted to what the agent produced or
 * claimed, not to an action). Patterns below were read off those objections; each one has a
 * matcher over the redacted `chosen` summary so the rule can point back at the decisions that
 * support it (ids only, never copies). Rule text is generic, written by hand, and carries no
 * user text. Evidence is thin (a dozen objections), so strength is conservative.
 */
import type { Decision, Rule } from "../shared/schema.js";
import { objectionGroup } from "./groups.js";

export interface ComplaintPattern {
  slug: string;
  /** The standing verification rule, imperative, <120 chars. */
  text: string;
  /** Tolerant of typos; applied to the redacted user reaction. */
  match: RegExp;
}

export const COMPLAINT_PATTERNS: ComplaintPattern[] = [
  {
    slug: "e2e-before-done",
    text: "Run the real flow end to end and report what the user would actually see before claiming done",
    match: /takes me straight|noth\w+ (has been|is|was)? ?\w*\s*(read|happen|work)|don'?t see|doesn'?t (work|show)/i,
  },
  {
    slug: "run-it-yourself",
    text: "Run sims, reloads and checks yourself; never hand manual test steps back to the user",
    match: /\b(can )?(u|you) (just )?run\b|wanna do it manually|do it manually|reload (the )?app|\brestart\b/i,
  },
  {
    slug: "match-reference-exactly",
    text: "Match the provided reference exactly; do not re-interpret or approximate it",
    match: /\bexactly\b|\bcopy this\b|re ?replicate/i,
  },
  {
    slug: "prove-real-data",
    text: "Show evidence the feature used the user's real data (connected must mean data was read)",
    match: /\bconnected\b|\blearn\w*|\bunders\w*tand/i,
  },
  {
    slug: "clean-state-check",
    text: "Verify from a clean state (fresh account, new sim, reload), not leftover state",
    match: /new sim|delete the account|test user|\bfresh\b|from scratch/i,
  },
];

const ruleId = (slug: string): string => `verify:${slug}`;

/**
 * Builds one done_ness Rule per pattern that at least one labeled result-objection supports.
 * `strength` is "strong" only with 3+ supporting objections; otherwise "weak".
 */
export function buildVerificationRules(
  decisions: Decision[],
  labeledRejectIds: ReadonlySet<string>,
  now: string = new Date().toISOString(),
): Rule[] {
  const objections = decisions.filter((d) => labeledRejectIds.has(d.id) && objectionGroup(d) === "result");
  const rules: Rule[] = [];
  for (const p of COMPLAINT_PATTERNS) {
    const sources = objections.filter((d) => p.match.test(d.chosen ?? ""));
    if (sources.length === 0) continue;
    rules.push({
      id: ruleId(p.slug),
      text: p.text,
      decisionType: "done_ness",
      scope: { kind: "global" },
      timesSeen: sources.length,
      strength: sources.length >= 3 ? "strong" : "weak",
      lastSeen: now,
      sourceDecisionIds: sources.map((d) => d.id),
      confirmedByUser: false,
      active: true,
    });
  }
  return rules;
}
