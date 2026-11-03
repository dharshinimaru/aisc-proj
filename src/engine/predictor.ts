/**
 * SonnetPredictor: given a decision + evidence, predict what the user would choose.
 *
 * Output-space convention (must match how src/ingest/decisions.ts fills `chosen`):
 *  - options non-empty: `choice` is exactly one of the options (the user's pick is stored as
 *    the matching option label; yes/ok answers are stored as `proposed`).
 *  - options empty, proposed exists: the model answers "accept" or "reject". We map that to the
 *    stored vocabulary: accept -> the proposed text (decisions.ts stores yes/ok as `proposed`),
 *    reject -> "no" (decisions.ts stores a bare no as "no"; corrections are stored as the
 *    user's redacted sentence, which choicesMatch treats as a match for "no" when it starts
 *    with a negation).
 *  - neither: `choice` is a short free-text answer.
 * Never throws: any failure returns a rawConfidence 0 fallback.
 */
import type { Decision, Prediction } from "../shared/schema.js";
import type { Evidence, Predictor } from "../shared/contracts.js";
import { redactSummary } from "../ingest/decisions.js";
import { MODELS, parseJsonLoose, type LlmClient } from "./llm.js";

type PredictInput = Pick<Decision, "type" | "context" | "options" | "proposed">;

const SYSTEM = `You predict what a specific developer would choose when their coding agent asks a question or proposes an action. You are given their standing rules and similar past decisions. Rules are strong evidence; weak rules are tentative.
Return ONLY a JSON object: {"choice": string, "confidence": number 0..1, "ruleIds": string[], "rationale": string under 160 chars}.
- If options are listed, "choice" must be exactly one of them.
- If there are no options but the agent proposed something, "choice" must be "accept" or "reject".
- Otherwise "choice" is a short answer.
"confidence" is your honest probability that the developer would make this choice. Use low confidence when evidence is thin or conflicting. "ruleIds" lists the rule ids you relied on.`;

const sha = (s: string): string => s.toLowerCase().trim();

function fallback(d: PredictInput): Omit<Prediction, "confidence"> {
  return { choice: d.proposed ?? d.options[0] ?? "unknown", rawConfidence: 0, ruleIds: [] };
}

function buildPrompt(d: PredictInput, evidence: Evidence): string {
  const payload = {
    type: d.type,
    context: { repo: d.context.repo, stack: d.context.stack, phase: d.context.phase },
    options: d.options,
    proposed: d.proposed,
    rules: evidence.rules.map((r) => ({ id: r.id, text: r.text, strength: r.strength })),
    similarPastDecisions: evidence.similar.slice(0, 5).map((s) => ({
      type: s.type,
      options: s.options,
      proposed: s.proposed,
      chosen: s.chosen,
    })),
  };
  return JSON.stringify(payload);
}

export class SonnetPredictor implements Predictor {
  /** `rethrow`: surface LLM/API failures instead of returning the fallback (the backtest counts them). */
  constructor(
    private readonly llm: LlmClient,
    private readonly opts: { rethrow?: boolean } = {},
  ) {}

  async predict(decision: PredictInput, evidence: Evidence): Promise<Omit<Prediction, "confidence">> {
    try {
      const text = await this.llm.complete({
        model: MODELS.sonnet,
        system: SYSTEM,
        user: buildPrompt(decision, evidence),
        maxTokens: 600,
      });
      const parsed = parseJsonLoose(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback(decision);
      const p = parsed as Record<string, unknown>;
      if (typeof p.choice !== "string" || !p.choice.trim()) return fallback(decision);

      const choice = this.resolveChoice(p.choice, decision);
      if (choice === undefined) return fallback(decision);

      const conf = typeof p.confidence === "number" && Number.isFinite(p.confidence) ? p.confidence : 0;
      const known = new Set(evidence.rules.map((r) => r.id));
      const ruleIds = Array.isArray(p.ruleIds)
        ? [...new Set(p.ruleIds.filter((id): id is string => typeof id === "string" && known.has(id)))]
        : [];
      const rationale = typeof p.rationale === "string" ? redactSummary(p.rationale, 160) : "";
      return {
        choice,
        rawConfidence: Math.min(1, Math.max(0, conf)),
        ruleIds,
        ...(rationale ? { rationale } : {}),
      };
    } catch (err) {
      if (this.opts.rethrow) throw err;
      return fallback(decision);
    }
  }

  private resolveChoice(raw: string, d: PredictInput): string | undefined {
    const c = raw.trim();
    if (d.options.length > 0) {
      const exact = d.options.find((o) => sha(o) === sha(c));
      if (exact) return exact;
      const loose = d.options.find((o) => choicesMatch(c, o));
      return loose; // not one of the options: unusable
    }
    if (d.proposed) {
      const n = normalize(c);
      if (/^(accept|yes|ok|okay|proceed|approve)$/.test(n)) return d.proposed;
      if (/^(reject|no|deny|decline)$/.test(n)) return "no";
      return undefined;
    }
    return redactSummary(c, 80);
  }
}

// ─── Matching (used by the backtest) ──────────────────────────────────

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const AFFIRM = new Set(["yes", "ok", "okay", "accept", "proceed", "y", "yeah", "sure"]);
const NEGATE_START = /^(no|nope|n|dont|do not|stop|wait|reject|revert|undo|wrong)\b/;

/**
 * Does a predicted choice match what the user actually chose? Normalized (lowercase, trimmed,
 * punctuation stripped). Matches when equal, when one contains the other (both >= 3 chars),
 * when both are affirmations (yes/ok/accept/proceed), or when the prediction is a rejection
 * ("no"/"reject") and the chosen text starts with a negation (corrections are stored as the
 * user's sentence). Does not assume anything about the decision's `proposed` text.
 */
export function choicesMatch(predicted: string, chosen: string): boolean {
  const a = normalize(predicted);
  const b = normalize(chosen);
  if (!a || !b) return false;
  if (a === b) return true;
  if (AFFIRM.has(a) && AFFIRM.has(b)) return true;
  if ((a === "no" || a === "reject") && NEGATE_START.test(b)) return true;
  if ((b === "no" || b === "reject") && NEGATE_START.test(a)) return true;
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) return true;
  return false;
}
