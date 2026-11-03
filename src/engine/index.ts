/**
 * Engine. STUB — Track A owns this folder.
 *
 * Implement the interfaces in src/shared/contracts.ts, one file each:
 *  detector.ts      [1] rules + small classifier, <50ms, no LLM
 *  retriever.ts     [2] sqlite-vec over Decision records, filtered by repo/stack/phase
 *  predictor.ts     [3] Sonnet judge: decision + evidence → choice + raw confidence
 *  calibrator.ts    [4] isotonic regression per decision type
 *  gate.ts          [5] pure function: red line → escalate, irreversible → higher bar, shadow vs auto
 *  drift.ts         [6] every 10 tool calls: Haiku summarizes path, Sonnet scores vs Task goal
 *  contextKeeper.ts [7] snapshot on pre_compact, render on session_start
 *  learner.ts       [8] live rule updates + nightly re-extract/recalibrate/decay
 *  backtest.ts      time-split replay: learn on >30 days old, predict last 30 days (DAY 1 CHECKPOINT)
 */

export {};
