/**
 * SonnetPredictor: given a decision + evidence, predict accept/reject (and, for rejects, what
 * the user wanted instead), or the chosen option for multiple-choice questions.
 *
 * predictDetailed returns {verdict, instead?, choice, rawConfidence, ruleIds, rationale?}.
 * `choice` is kept in the stored vocabulary for the Predictor contract:
 *  - options >= 2: exactly one of the options; verdict = accept iff choice equals `proposed`.
 *  - otherwise: accept -> `proposed` (or "accept"), reject -> `instead` (or "reject").
 * Never throws (unless opts.rethrow): any failure returns a rawConfidence 0 fallback that
 * predicts accept (accepts dominate real histories).
 */
import type { Decision, Prediction } from "../shared/schema.js";
import type { Evidence, Predictor } from "../shared/contracts.js";
import { redactSummary } from "../ingest/decisions.js";
import { MODELS, parseJsonLoose, type LlmClient } from "./llm.js";
import { actualOutcome, type Verdict } from "./verdict.js";

type PredictInput = Pick<Decision, "type" | "context" | "options" | "proposed">;

export type DetailedPrediction = Omit<Prediction, "confidence"> & { verdict: Verdict; instead?: string };

const SYSTEM = `You predict what a specific developer would do when their coding agent asks a question or proposes an action. You are given their standing rules and similar past decisions (each with the developer's verdict: accept or reject, and for rejects what they wanted instead). Most proposals are accepted; reject only when the evidence supports it. Rules are strong evidence; weak rules are tentative.
Return ONLY a JSON object: {"verdict": "accept" | "reject", "instead": string (max 80 chars, only when verdict is reject: what the developer would want instead), "choice": string (only when options has 2+ entries: must be exactly one of them), "confidence": number 0..1, "ruleIds": string[], "rationale": string under 160 chars}.
"confidence" is your honest probability that the verdict (or choice) is right. Use low confidence when evidence is thin or conflicting. "ruleIds" lists the rule ids you relied on.`;

export const norm = (s: string): string => s.toLowerCase().trim();

function fallback(d: PredictInput): DetailedPrediction {
  return { choice: d.proposed ?? d.options[0] ?? "unknown", rawConfidence: 0, ruleIds: [], verdict: "accept" };
}

function buildPrompt(d: PredictInput, evidence: Evidence): string {
  const payload = {
    type: d.type,
    context: { repo: d.context.repo, stack: d.context.stack, phase: d.context.phase },
    options: d.options,
    proposed: d.proposed,
    rules: evidence.rules.map((r) => ({ id: r.id, text: r.text, strength: r.strength })),
    similarPastDecisions: evidence.similar.slice(0, 5).map((s) => {
      const o = actualOutcome(s);
      return {
        type: s.type,
        options: s.options,
        proposed: s.proposed,
        ...(o.kind === "choice"
          ? { chosen: o.chosen }
          : { verdict: o.verdict, ...(o.instead ? { instead: o.instead } : {}) }),
      };
    }),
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
    const { verdict: _v, instead: _i, ...rest } = await this.predictDetailed(decision, evidence);
    return rest;
  }

  async predictDetailed(decision: PredictInput, evidence: Evidence): Promise<DetailedPrediction> {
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

      let verdict: Verdict;
      let instead: string | undefined;
      let choice: string;
      if (decision.options.length >= 2) {
        const raw = typeof p.choice === "string" ? p.choice.trim() : "";
        const opt =
          decision.options.find((o) => norm(o) === norm(raw)) ??
          (raw ? decision.options.find((o) => choicesMatch(raw, o)) : undefined);
        if (!opt) return fallback(decision); // not one of the options: no confidence in it
        choice = opt;
        verdict = decision.proposed !== undefined && norm(choice) === norm(decision.proposed) ? "accept" : "reject";
      } else {
        if (p.verdict !== "accept" && p.verdict !== "reject") return fallback(decision);
        verdict = p.verdict;
        if (verdict === "reject" && typeof p.instead === "string" && p.instead.trim()) {
          instead = redactSummary(p.instead, 80);
        }
        choice = verdict === "accept" ? (decision.proposed ?? "accept") : (instead ?? "reject");
      }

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
        verdict,
        ...(instead ? { instead } : {}),
      };
    } catch (err) {
      if (this.opts.rethrow) throw err;
      return fallback(decision);
    }
  }
}

// ─── Matching (multiple-choice scoring) ──────────────────────────────────

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const AFFIRM = new Set(["yes", "ok", "okay", "accept", "proceed", "y", "yeah", "sure"]);

/**
 * Does a predicted choice match what the user actually chose? Normalized (lowercase, trimmed,
 * punctuation stripped). Matches when equal, when one contains the other (both >= 3 chars),
 * when both are affirmations (yes/ok/accept/proceed). Used only for multiple-choice (option
 * label) scoring; accept/reject is scored structurally via verdict.ts.
 */
export function choicesMatch(predicted: string, chosen: string): boolean {
  const a = normalize(predicted);
  const b = normalize(chosen);
  if (!a || !b) return false;
  if (a === b) return true;
  if (AFFIRM.has(a) && AFFIRM.has(b)) return true;
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) return true;
  return false;
}
