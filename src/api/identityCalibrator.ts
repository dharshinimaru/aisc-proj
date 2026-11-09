import type { Answer, CalibrationKey, Calibrator, RawScore } from "../shared/decision.js";

export const IDENTITY_CALIBRATION_VERSION = "identity-v0";

/** Pass-through calibrator used until Track A's hierarchical calibrator merges. */
export class IdentityCalibrator implements Calibrator {
  async calibrate(_key: CalibrationKey, raw: RawScore): Promise<{ answer: Answer; version: string }> {
    const version = IDENTITY_CALIBRATION_VERSION;
    if (raw.type === "noul") return { answer: { value: raw.p }, version };
    const entries = Object.entries(raw.distribution);
    let best = entries[0]!;
    for (const e of entries) if (e[1] > best[1]) best = e;
    const value = raw.type === "score" ? Number(best[0]) : best[0];
    return { answer: { value, distribution: { ...raw.distribution }, confidence: best[1] } as Answer, version };
  }
  async observe(): Promise<void> {}
  async refitPriors(): Promise<void> {}
}
