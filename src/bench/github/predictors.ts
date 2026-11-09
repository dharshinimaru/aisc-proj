/**
 * The three predictors, all answering the same question on the same test points:
 *   P(reviewer's first decisive review of this PR is APPROVED).
 *
 *  (c) per-repo base rate       — no reviewer history
 *  (a) frontier LLM + history   — the reviewer's past reviews in context
 *  (d) Personify                — (a)'s engine prompt + verified user state (lessons) → raw p,
 *                                  then per-user calibration (applied by the runner via HierarchicalCalibrator)
 *
 * Jev (the other baseline in the spec) is skipped: no API access. Noted in the report.
 */
import { parseJsonLoose } from "../../engine/llm.js";
import type { MeteredLlm } from "./llm.js";
import { buildUserPrompt, parsePApprove, SYSTEM } from "./prompt.js";
import { BENCH_DOMAIN, userStateFrom } from "./lessons.js";
import type { PrFeatures, ReviewEvent } from "./types.js";

export interface Prediction {
  p: number;
  costUsd: number;
  latencyMs: number;
  /** false → the model's answer could not be parsed and `p` is a fallback. */
  parsed: boolean;
}

// ── (c) per-repo base rate ──────────────────────────────────────────

/** Approve rate of a repo over *all* reviewers' reviews strictly before a cutoff (Laplace-smoothed). */
export class RepoBaseRate {
  private readonly byRepo = new Map<string, { ts: string[]; cumApproved: number[] }>();
  private readonly all: { ts: string[]; cumApproved: number[] };

  constructor(events: ReviewEvent[]) {
    const sorted = [...events].sort((a, b) => a.ts.localeCompare(b.ts));
    const build = (list: ReviewEvent[]) => {
      const ts: string[] = [];
      const cum: number[] = [];
      let c = 0;
      for (const e of list) {
        if (e.label === "approved") c++;
        ts.push(e.ts);
        cum.push(c);
      }
      return { ts, cumApproved: cum };
    };
    this.all = build(sorted);
    const groups = new Map<string, ReviewEvent[]>();
    for (const e of sorted) {
      const g = groups.get(e.pr.repo);
      if (g) g.push(e);
      else groups.set(e.pr.repo, [e]);
    }
    for (const [repo, list] of groups) this.byRepo.set(repo, build(list));
  }

  private rate(idx: { ts: string[]; cumApproved: number[] }, cutoff: string): { n: number; approved: number } {
    // number of events with ts < cutoff
    let lo = 0;
    let hi = idx.ts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (idx.ts[mid]! < cutoff) lo = mid + 1;
      else hi = mid;
    }
    return { n: lo, approved: lo === 0 ? 0 : idx.cumApproved[lo - 1]! };
  }

  predict(repo: string, cutoffTs: string): Prediction {
    const idx = this.byRepo.get(repo);
    let { n, approved } = idx ? this.rate(idx, cutoffTs) : { n: 0, approved: 0 };
    if (n === 0) ({ n, approved } = this.rate(this.all, cutoffTs)); // unseen repo → global rate
    return { p: (approved + 1) / (n + 2), costUsd: 0, latencyMs: 0, parsed: true };
  }
}

// ── (a) and (d)-raw: same engine, optionally with verified user state ──

export interface LlmPredictorOptions {
  llm: MeteredLlm;
  model: string;
  /** Most-recent reviews put in context. */
  contextCap: number;
}

async function ask(
  o: LlmPredictorOptions,
  history: ReviewEvent[],
  target: PrFeatures,
  withState: boolean,
  user: string,
): Promise<Prediction> {
  const ctx = history.slice(-o.contextCap);
  const state = withState ? userStateFrom(user, ctx) : null;
  const res = await o.llm.complete({
    model: o.model,
    system: SYSTEM,
    user: buildUserPrompt(ctx, target, state),
    maxTokens: 1024,
  });
  const p = parsePApprove(res.text, parseJsonLoose);
  if (p !== null) return { p, costUsd: res.costUsd, latencyMs: res.latencyMs, parsed: true };
  // Fallback: the reviewer's approve rate in context (0.5 if none) — counted as a parse failure in the report.
  const fb = ctx.length ? ctx.filter((e) => e.label === "approved").length / ctx.length : 0.5;
  return { p: fb, costUsd: res.costUsd, latencyMs: res.latencyMs, parsed: false };
}

/** (a) frontier LLM with the reviewer's past reviews in context. */
export const predictFrontier = (o: LlmPredictorOptions, history: ReviewEvent[], target: PrFeatures, user: string) =>
  ask(o, history, target, false, user);

/**
 * (d) Personify's engine score, before calibration: (a)'s prompt plus verified lessons mined
 * from the same history. With no verified lessons the prompt is byte-identical to (a)'s, so the
 * response cache makes it free and the two raw scores coincide by construction.
 */
export const predictPersonifyRaw = (o: LlmPredictorOptions, history: ReviewEvent[], target: PrFeatures, user: string) =>
  ask(o, history, target, true, user);

export { BENCH_DOMAIN };
