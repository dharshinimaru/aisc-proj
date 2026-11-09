import {
  MAX_QUESTIONS_PER_CALL,
  type DecideRequest,
  type GrantRequest,
  type OutcomeKind,
  type Question,
  type ReportOutcomeRequest,
} from "../shared/decision.js";
import { validateQuestions } from "../core/engine/schema.js";

export class ValidationError extends Error {}

const ID = /^[\w.:@-]{1,128}$/;
const OUTCOMES: OutcomeKind[] = ["accepted", "rejected", "edited", "undone", "returned", "disputed"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (m: string): never => { throw new ValidationError(m); };
const str = (v: unknown, name: string, max: number): string => {
  if (typeof v !== "string" || v.length === 0 || v.length > max) fail(`${name} must be a non-empty string (≤ ${max} chars)`);
  return v as string;
};
export const idStr = (v: unknown, name: string): string => {
  const s = str(v, name, 128);
  if (!ID.test(s)) fail(`${name} has invalid characters`);
  return s;
};

function question(name: string, v: unknown): Question {
  if (!isObj(v)) return fail(`question ${name} must be an object`);
  const instructions = str(v.instructions, `question ${name}.instructions`, 2000);
  if (v.type === "noul") return { type: "noul", instructions };
  if (v.type === "choice") {
    if (!Array.isArray(v.options) || !v.options.every((o) => typeof o === "string" && o.length > 0 && o.length <= 200)) fail(`question ${name}.options must be strings`);
    return { type: "choice", instructions, options: v.options as string[] };
  }
  if (v.type === "score") {
    if (typeof v.min !== "number" || typeof v.max !== "number") fail(`question ${name} needs numeric min and max`);
    return { type: "score", instructions, min: v.min as number, max: v.max as number };
  }
  return fail(`question ${name}.type must be choice, noul or score`);
}

export function parseDecide(body: unknown): DecideRequest {
  if (!isObj(body)) return fail("body must be an object");
  if (!isObj(body.state)) fail("state must be an object");
  if (!isObj(body.questions)) fail("questions must be an object");
  const entries = Object.entries(body.questions as Record<string, unknown>);
  if (entries.length < 1 || entries.length > MAX_QUESTIONS_PER_CALL) fail(`questions must have 1..${MAX_QUESTIONS_PER_CALL} entries`);
  const questions: Record<string, Question> = {};
  for (const [k, v] of entries) {
    if (k.length === 0 || k.length > 64) fail("question names must be 1..64 chars");
    questions[k] = question(k, v);
  }
  try { validateQuestions(questions); } catch (e) { fail((e as Error).message); }
  if (body.context !== undefined && (typeof body.context !== "string" || body.context.length > 50_000)) fail("context must be a string ≤ 50000 chars");
  if (body.shadow !== undefined && typeof body.shadow !== "boolean") fail("shadow must be a boolean");
  return {
    user: idStr(body.user, "user"),
    agent: idStr(body.agent, "agent"),
    domain: idStr(body.domain, "domain"),
    state: body.state as Record<string, unknown>,
    ...(body.context !== undefined ? { context: body.context as string } : {}),
    questions,
    ...(body.shadow !== undefined ? { shadow: body.shadow as boolean } : {}),
  };
}

export function parseOutcome(body: unknown): ReportOutcomeRequest {
  if (!isObj(body)) return fail("body must be an object");
  if (!OUTCOMES.includes(body.outcome as OutcomeKind)) fail(`outcome must be one of ${OUTCOMES.join(", ")}`);
  if (body.signal !== "explicit" && body.signal !== "implicit") fail("signal must be explicit or implicit");
  const out: ReportOutcomeRequest = { decision_id: idStr(body.decision_id, "decision_id"), outcome: body.outcome as OutcomeKind, signal: body.signal as "explicit" | "implicit" };
  if (body.final !== undefined) {
    if (typeof body.final !== "string" && typeof body.final !== "number") fail("final must be a string or number");
    out.final = body.final as string | number;
  }
  if (body.finals !== undefined) {
    if (!isObj(body.finals) || !Object.values(body.finals).every((x) => ["string", "number", "boolean"].includes(typeof x))) fail("finals must map question names to string|number|boolean");
    out.finals = body.finals as Record<string, string | number | boolean>;
  }
  if (body.note !== undefined) out.note = str(body.note, "note", 2000);
  return out;
}

export function parseGrant(body: unknown): GrantRequest {
  if (!isObj(body)) return fail("body must be an object");
  const agent = idStr(body.agent, "agent");
  if (body.revoke === true) return { agent, domains: [], revoke: true };
  if (!Array.isArray(body.domains) || body.domains.length === 0 || body.domains.length > 64) fail("domains must be a non-empty array");
  const domains = (body.domains as unknown[]).map((d) => idStr(d, "domain"));
  let expires_at: string | null = null;
  if (body.expires_at != null) {
    const t = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
    if (Number.isNaN(t)) fail("expires_at must be an ISO 8601 timestamp or null");
    expires_at = new Date(t).toISOString();
  }
  return { agent, domains, expires_at };
}
