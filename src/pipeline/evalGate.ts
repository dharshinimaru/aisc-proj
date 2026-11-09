/**
 * Eval gate (Track C pipeline): candidate vs current engine+calibration on HELD-OUT outcomes.
 *
 * Held-out = decisions made at/after the cutoff; the candidate priors were fit only on decisions before it.
 * Both models are scored on the same events from the engine's stored raw output:
 *   current   = pooled priors now in force (calibration rows user_id '*'), identity if none exist
 *   candidate = freshly refit pooled priors
 * `live` (what users actually got, incl. per-user calibration) is reported for context, not gated.
 */
import type { CalibrationParams } from "../shared/decision.js";
import {
  metrics,
  observations,
  type LabeledDecision,
  type Metrics,
  type Obs,
  type PriorMap,
  priorKey,
  ece,
  toPriorMap,
} from "./calibrationFit.js";

export interface GateConfig {
  /** Minimum scored held-out events; fewer fails the gate (no evidence, no rollout). */
  minHeldOut: number;
  /** Candidate Brier must beat current by at least this much. */
  minBrierGain: number;
  eceTolerance: number;
  userEceTolerance: number;
  /** Floor for the accuracy tolerance; the effective tolerance is max(this, 1/sqrt(n)) ~ 2 standard errors. */
  accuracyTolerance: number;
}

export const DEFAULT_GATE: GateConfig = {
  minHeldOut: 100,
  minBrierGain: 0.0005,
  eceTolerance: 0.005,
  userEceTolerance: 0.01,
  accuracyTolerance: 0.01,
};

export interface GateResult {
  pass: boolean;
  reasons: string[];
  thresholds: GateConfig;
  candidate: Metrics;
  current: Metrics;
  live: Metrics;
}

export function runGate(
  heldOut: LabeledDecision[],
  candidate: CalibrationParams[],
  current: CalibrationParams[],
  cfg: GateConfig = DEFAULT_GATE,
): GateResult {
  const cand = metrics(observations(heldOut, { priors: toPriorMap(candidate) }));
  const cur = metrics(observations(heldOut, { priors: toPriorMap(current) }));
  const live = metrics(observations(heldOut, "live"));
  const reasons: string[] = [];

  if (candidate.length === 0) reasons.push("no_candidate_priors");
  if (cand.n < cfg.minHeldOut) reasons.push(`insufficient_heldout: ${cand.n} < ${cfg.minHeldOut}`);
  if (cand.n >= cfg.minHeldOut && candidate.length > 0) {
    if (cand.brier! > cur.brier! - cfg.minBrierGain) {
      reasons.push(`brier_not_improved: ${cand.brier!.toFixed(4)} vs ${cur.brier!.toFixed(4)} (need gain >= ${cfg.minBrierGain})`);
    }
    if (cand.ece! > cur.ece! + cfg.eceTolerance) reasons.push(`ece_regressed: ${cand.ece!.toFixed(4)} vs ${cur.ece!.toFixed(4)}`);
    if (cand.ece_user_mean !== null && cur.ece_user_mean !== null && cand.ece_user_mean > cur.ece_user_mean + cfg.userEceTolerance) {
      reasons.push(`user_ece_regressed: ${cand.ece_user_mean.toFixed(4)} vs ${cur.ece_user_mean.toFixed(4)}`);
    }
    // Accuracy at a 0.5 threshold is noisy and secondary to calibration: only a drop beyond sampling noise blocks.
    const accTol = Math.max(cfg.accuracyTolerance, 1 / Math.sqrt(cand.n));
    if (cand.accuracy! < cur.accuracy! - accTol) {
      reasons.push(`accuracy_regressed: ${cand.accuracy!.toFixed(4)} vs ${cur.accuracy!.toFixed(4)} (tolerance ${accTol.toFixed(3)})`);
    }
  }
  return { pass: reasons.length === 0, reasons, thresholds: cfg, candidate: cand, current: cur, live };
}

/** Fill each candidate prior's ece/brier from its held-out events (null under 10 events). */
export function withHeldOutQuality(heldOut: LabeledDecision[], candidate: CalibrationParams[]): CalibrationParams[] {
  const priors: PriorMap = toPriorMap(candidate);
  const by = new Map<string, Obs[]>();
  for (const o of observations(heldOut, { priors })) {
    const k = priorKey(o.domain, o.qtype);
    by.set(k, [...(by.get(k) ?? []), o]);
  }
  return candidate.map((c) => {
    const obs = by.get(priorKey(c.domain, c.question_type)) ?? [];
    if (obs.length < 10) return c;
    return { ...c, ece: ece(obs), brier: obs.reduce((s, o) => s + (o.p - o.y) ** 2, 0) / obs.length };
  });
}
