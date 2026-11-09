/**
 * Pooled calibration priors (Track C pipeline). Fits one monotone (isotonic) raw -> calibrated map per
 * (domain, question type) across ALL users, using only decisions made before a cutoff so the eval gate's
 * held-out window stays untouched. Output uses the shared CalibrationParams shape with user = "*".
 *
 * Per-user tightening of the prior is Track A's live Calibrator.observe; this is the weekly pooled layer.
 */
import type { Answer, CalibrationParams, Question, QuestionType, RawScore } from "../shared/decision.js";
import { asDate, asObj, type PipelineDb } from "./types.js";

export const POOLED_USER = "*";
export const PROB_FLOOR = 0.01;
export const MAX_KNOTS = 20;

export type Knots = CalibrationParams["knots"];
export type Truth = string | number | boolean;

/** One scored binary event: a probability, whether it happened, and whether the argmax answer was right. */
export interface Obs {
  user: string;
  domain: string;
  qtype: "noul" | "choice";
  p: number;
  y: 0 | 1;
  correct: boolean;
}

export interface LabeledDecision {
  id: string;
  user: string;
  domain: string;
  ts: Date;
  questions: Record<string, Question>;
  raw: Record<string, RawScore>;
  answers: Record<string, Answer>;
  /** Ground truth per question key, derived from the latest outcome. */
  truth: Record<string, Truth>;
}

const clampP = (p: number): number => Math.min(1 - PROB_FLOOR, Math.max(PROB_FLOOR, p));

// ─── Ground truth ─────────────────────────────────────────────────────

/** noul: accepted = yes, anything else (rejected, edited, undone, returned, disputed) = no. choice: the final option. */
export function deriveTruth(
  questions: Record<string, Question>,
  outcome: string,
  final: unknown,
  finals: unknown,
): Record<string, Truth> {
  const out: Record<string, Truth> = {};
  const per = finals && typeof finals === "object" ? (finals as Record<string, unknown>) : {};
  const keys = Object.keys(questions);
  for (const key of keys) {
    const q = questions[key]!;
    const f = per[key];
    if (q.type === "noul") {
      if (typeof f === "boolean") out[key] = f;
      else out[key] = outcome === "accepted";
    } else if (q.type === "choice") {
      const pick = typeof f === "string" ? f : keys.length === 1 && typeof final === "string" ? final : undefined;
      if (pick !== undefined && q.options.includes(pick)) out[key] = pick;
    }
  }
  return out;
}

/** Decisions with a latest outcome, within [from, to) on decision time. Shadow and holdout included (they are scored). */
export async function loadLabeled(db: PipelineDb, window: { from?: Date; to?: Date }): Promise<LabeledDecision[]> {
  const rows = await db.query(
    `WITH latest AS (
       SELECT DISTINCT ON (decision_id) decision_id, outcome, final, finals
       FROM outcomes ORDER BY decision_id, ts DESC, id DESC)
     SELECT d.id, d.user_id, d.domain, d.ts, d.questions, d.raw, d.answers, l.outcome, l.final, l.finals
     FROM decisions d JOIN latest l ON l.decision_id = d.id
     WHERE ($1::timestamptz IS NULL OR d.ts >= $1) AND ($2::timestamptz IS NULL OR d.ts < $2)
     ORDER BY d.ts, d.id`,
    [window.from ?? null, window.to ?? null],
  );
  return rows.map((r) => {
    const questions = asObj<Record<string, Question>>(r.questions);
    return {
      id: String(r.id),
      user: String(r.user_id),
      domain: String(r.domain),
      ts: asDate(r.ts),
      questions,
      raw: asObj<Record<string, RawScore>>(r.raw),
      answers: asObj<Record<string, Answer>>(r.answers),
      truth: deriveTruth(questions, String(r.outcome), r.final, asObj<unknown>(r.finals)),
    };
  });
}

// ─── Isotonic fit ─────────────────────────────────────────────────────

interface Block {
  w: number;
  p: number; // weighted mean raw
  y: number; // weighted mean outcome
}

/** Pool-adjacent-violators over equal-count bins; returns monotone non-decreasing knots (<= MAX_KNOTS). */
export function fitIsotonic(points: { p: number; y: number }[], maxKnots = MAX_KNOTS): Knots {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => a.p - b.p);
  const nBins = Math.min(maxKnots, sorted.length);
  const blocks: Block[] = [];
  for (let b = 0; b < nBins; b++) {
    const lo = Math.floor((b * sorted.length) / nBins);
    const hi = Math.floor(((b + 1) * sorted.length) / nBins);
    const slice = sorted.slice(lo, hi);
    if (slice.length === 0) continue;
    blocks.push({
      w: slice.length,
      p: slice.reduce((s, x) => s + x.p, 0) / slice.length,
      y: slice.reduce((s, x) => s + x.y, 0) / slice.length,
    });
  }
  const stack: Block[] = [];
  for (const cur of blocks) {
    let b = { ...cur };
    while (stack.length > 0 && stack[stack.length - 1]!.y > b.y) {
      const prev = stack.pop()!;
      const w = prev.w + b.w;
      b = { w, p: (prev.p * prev.w + b.p * b.w) / w, y: (prev.y * prev.w + b.y * b.w) / w };
    }
    stack.push(b);
  }
  return stack.map((b) => ({ raw: round(b.p), calibrated: round(clampP(b.y)) }));
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

export function applyKnots(knots: Knots | undefined, p: number): number {
  if (!knots || knots.length === 0) return p;
  const first = knots[0]!;
  const last = knots[knots.length - 1]!;
  if (p <= first.raw) return first.calibrated;
  if (p >= last.raw) return last.calibrated;
  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1]!;
    const b = knots[i]!;
    if (p <= b.raw) {
      if (b.raw === a.raw) return b.calibrated;
      return a.calibrated + ((p - a.raw) * (b.calibrated - a.calibrated)) / (b.raw - a.raw);
    }
  }
  return last.calibrated;
}

// ─── Observations ─────────────────────────────────────────────────────

export type Mode = "raw" | "live" | { priors: PriorMap };
export type PriorMap = Map<string, Knots>;
export const priorKey = (domain: string, qtype: QuestionType): string => `${domain}\u0000${qtype}`;

function argmax(dist: Record<string, number>): { key: string; p: number } | null {
  let best: { key: string; p: number } | null = null;
  for (const [key, p] of Object.entries(dist)) if (typeof p === "number" && (!best || p > best.p)) best = { key, p };
  return best;
}

/** One scored event for question `key` of decision `d` under `mode`, or null when it cannot be scored. */
export function observe(d: LabeledDecision, key: string, mode: Mode): Obs | null {
  const q = d.questions[key];
  const truth = d.truth[key];
  if (!q || truth === undefined) return null;
  if (q.type === "noul") {
    const truthYes = truth === true;
    let p: number | undefined;
    if (mode === "live") {
      const a = d.answers[key] as { value?: unknown } | undefined;
      p = typeof a?.value === "number" ? a.value : undefined;
    } else {
      const r = d.raw[key];
      if (r?.type === "noul" && typeof r.p === "number") {
        p = mode === "raw" ? r.p : applyKnots(mode.priors.get(priorKey(d.domain, "noul")), r.p);
      }
    }
    if (p === undefined || !Number.isFinite(p)) return null;
    p = clampP(p);
    return { user: d.user, domain: d.domain, qtype: "noul", p, y: truthYes ? 1 : 0, correct: p >= 0.5 === truthYes };
  }
  if (q.type === "choice" && typeof truth === "string") {
    let top: { key: string; p: number } | null = null;
    if (mode === "live") {
      const a = d.answers[key] as { value?: unknown; confidence?: unknown } | undefined;
      if (typeof a?.value === "string" && typeof a.confidence === "number") top = { key: a.value, p: a.confidence };
    } else {
      const r = d.raw[key];
      if (r?.type === "choice") {
        const m = argmax(r.distribution);
        if (m) top = { key: m.key, p: mode === "raw" ? m.p : applyKnots(mode.priors.get(priorKey(d.domain, "choice")), m.p) };
      }
    }
    if (!top || !Number.isFinite(top.p)) return null;
    const hit = top.key === truth;
    return { user: d.user, domain: d.domain, qtype: "choice", p: clampP(top.p), y: hit ? 1 : 0, correct: hit };
  }
  return null; // score questions are not fitted in Phase 1
}

export function observations(ds: LabeledDecision[], mode: Mode): Obs[] {
  const out: Obs[] = [];
  for (const d of ds) for (const key of Object.keys(d.questions)) {
    const o = observe(d, key, mode);
    if (o) out.push(o);
  }
  return out;
}

// ─── Fit ──────────────────────────────────────────────────────────────

export interface FitOptions {
  /** Minimum pooled observations per (domain, type) to emit a prior. */
  minPool?: number;
  version: string;
  now?: Date;
}

export function fitPriors(train: LabeledDecision[], opts: FitOptions): CalibrationParams[] {
  const groups = new Map<string, { domain: string; qtype: "noul" | "choice"; pts: { p: number; y: number }[] }>();
  for (const o of observations(train, "raw")) {
    const k = priorKey(o.domain, o.qtype);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { domain: o.domain, qtype: o.qtype, pts: [] }));
    g.pts.push({ p: o.p, y: o.y });
  }
  const out: CalibrationParams[] = [];
  for (const g of groups.values()) {
    if (g.pts.length < (opts.minPool ?? 30)) continue;
    out.push({
      user: POOLED_USER,
      domain: g.domain,
      question_type: g.qtype,
      version: opts.version,
      n_outcomes: g.pts.length,
      knots: fitIsotonic(g.pts),
      ece: null,
      brier: null,
      updated_at: (opts.now ?? new Date()).toISOString(),
    });
  }
  return out.sort((a, b) => (a.domain + a.question_type).localeCompare(b.domain + b.question_type));
}

export const toPriorMap = (ps: CalibrationParams[]): PriorMap =>
  new Map(ps.map((p) => [priorKey(p.domain, p.question_type), p.knots]));

/** The pooled priors currently in force (calibration rows with user_id = '*'). */
export async function loadCurrentPriors(db: PipelineDb): Promise<CalibrationParams[]> {
  const rows = await db.query(`SELECT params FROM calibration WHERE user_id = $1`, [POOLED_USER]);
  return rows.map((r) => asObj<CalibrationParams>(r.params));
}

export async function activatePriors(db: PipelineDb, priors: CalibrationParams[]): Promise<void> {
  for (const p of priors) {
    await db.query(
      `INSERT INTO calibration (user_id, domain, question_type, params, updated_at) VALUES ($1,$2,$3,$4::jsonb, now())
       ON CONFLICT (user_id, domain, question_type) DO UPDATE SET params = EXCLUDED.params, updated_at = now()`,
      [POOLED_USER, p.domain, p.question_type, JSON.stringify(p)],
    );
  }
}

// ─── Metrics ──────────────────────────────────────────────────────────

export interface Metrics {
  n: number;
  brier: number | null;
  ece: number | null;
  accuracy: number | null;
  /** Mean ECE over users with at least `minUserN` events (null if none qualify). */
  ece_user_mean: number | null;
  users_scored: number;
}

export function ece(obs: Pick<Obs, "p" | "y">[], bins = 10): number | null {
  if (obs.length === 0) return null;
  const b = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
  for (const o of obs) {
    const i = Math.min(bins - 1, Math.floor(o.p * bins));
    b[i]!.n++;
    b[i]!.p += o.p;
    b[i]!.y += o.y;
  }
  return b.reduce((s, x) => (x.n === 0 ? s : s + (x.n / obs.length) * Math.abs(x.p / x.n - x.y / x.n)), 0);
}

export function metrics(obs: Obs[], minUserN = 10): Metrics {
  if (obs.length === 0) return { n: 0, brier: null, ece: null, accuracy: null, ece_user_mean: null, users_scored: 0 };
  const byUser = new Map<string, Obs[]>();
  for (const o of obs) byUser.set(o.user, [...(byUser.get(o.user) ?? []), o]);
  const per = [...byUser.values()].filter((u) => u.length >= minUserN).map((u) => ece(u)!);
  return {
    n: obs.length,
    brier: obs.reduce((s, o) => s + (o.p - o.y) ** 2, 0) / obs.length,
    ece: ece(obs),
    accuracy: obs.filter((o) => o.correct).length / obs.length,
    ece_user_mean: per.length ? per.reduce((a, b) => a + b, 0) / per.length : null,
    users_scored: per.length,
  };
}
