import type { Question, RawScore } from "../../shared/decision.js";

export const MAX_SCORE_VALUES = 21;

export function validateQuestions(questions: Record<string, Question>): void {
  for (const [name, q] of Object.entries(questions)) {
    if (q.type === "choice") {
      const n = q.options.length;
      if (n < 2 || n > 32 || new Set(q.options).size !== n) throw new Error(`question ${name}: need 2..32 unique options`);
    } else if (q.type === "score") {
      if (!Number.isInteger(q.min) || !Number.isInteger(q.max) || q.max <= q.min || q.max - q.min + 1 > MAX_SCORE_VALUES) {
        throw new Error(`question ${name}: score needs integer min < max with at most ${MAX_SCORE_VALUES} values`);
      }
    } else if (q.type !== "noul") {
      throw new Error(`question ${name}: unknown type`);
    }
  }
}

export const scoreKeys = (min: number, max: number): string[] =>
  Array.from({ length: max - min + 1 }, (_, i) => String(min + i));

const num = { type: "number" } as const;
const objOf = (keys: string[]) => ({
  type: "object",
  properties: Object.fromEntries(keys.map((k) => [k, num])),
  required: keys,
  additionalProperties: false,
});

/** JSON schema for structured output: one entry per question, keyed over the DECLARED options only. */
export function buildOutputSchema(questions: Record<string, Question>): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(questions)) {
    if (q.type === "choice") props[name] = objOf(q.options);
    else if (q.type === "score") props[name] = objOf(scoreKeys(q.min, q.max));
    else props[name] = objOf(["yes"]);
  }
  return {
    type: "object",
    properties: { answers: { type: "object", properties: props, required: Object.keys(props), additionalProperties: false }, why: { type: "string" } },
    required: ["answers", "why"],
    additionalProperties: false,
  };
}

function normalize(keys: string[], dist: unknown): Record<string, number> {
  const d = (dist && typeof dist === "object" ? dist : {}) as Record<string, unknown>;
  const vals = keys.map((k) => {
    const v = d[k];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  });
  const sum = vals.reduce((a, b) => a + b, 0);
  return Object.fromEntries(keys.map((k, i) => [k, sum > 0 ? vals[i]! / sum : 1 / keys.length]));
}

/** Validates model output against the declared questions; ignores undeclared keys; renormalizes. */
export function toRawScores(questions: Record<string, Question>, answers: unknown): Record<string, RawScore> {
  const a = (answers && typeof answers === "object" ? answers : {}) as Record<string, unknown>;
  const out: Record<string, RawScore> = {};
  for (const [name, q] of Object.entries(questions)) {
    const v = a[name] as Record<string, unknown> | undefined;
    if (v === undefined || typeof v !== "object" || v === null) throw new Error(`model output missing answer for ${name}`);
    if (q.type === "choice") out[name] = { type: "choice", distribution: normalize(q.options, v) };
    else if (q.type === "score") out[name] = { type: "score", distribution: normalize(scoreKeys(q.min, q.max), v) };
    else {
      const p = v.yes;
      if (typeof p !== "number" || !Number.isFinite(p)) throw new Error(`model output invalid for ${name}`);
      out[name] = { type: "noul", p: Math.min(1, Math.max(0, p)) };
    }
  }
  return out;
}
