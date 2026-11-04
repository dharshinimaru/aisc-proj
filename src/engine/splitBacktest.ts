/**
 * Split objection backtest: objections are evaluated as TWO separate groups.
 *
 *  - ACTION: population = decisions with group 'none' | 'action'; positive = 'action'.
 *    Scored by the (frozen) ObjectionDetector with the same input as detectionBacktest.
 *  - RESULT: population = decisions with group 'none' | 'result'; positive = 'result'.
 *    Scored by DoneCheckDetector from the goal, redirections, agent summary and tool results
 *    that came BEFORE the user's message.
 *
 * Rolling, time-ordered, no leakage (same protocol as runDetectionBacktest). The current
 * decision's chosen/signal/userText never reach a detector; userText is used only by the judge.
 *
 * Privacy: the report holds counts and rates only; formatSplitReport prints no decision text.
 */
import type { Decision, Rule } from "../shared/schema.js";
import type { LlmClient } from "./llm.js";
import { extractRules } from "./rules.js";
import { mulberry32 } from "./backtest.js";
import { ObjectionDetector, redirectionsFor, selectRules, similarRejects, summarizeGoal } from "./objection.js";
import { DoneCheckDetector, selectActiveRules } from "./doneCheck.js";
import { judgeSameIntent, type JudgeVerdict } from "./judge.js";
import { objectionGroup, type ObjectionGroup } from "./groups.js";
import {
  TARGET_PRECISION,
  TARGET_RECALL,
  analyze,
  byTs,
  defaultThresholds,
  f2,
  formatAnalysis,
  verdictOf,
  type Analysis,
  type DetectionSession,
  type Item,
} from "./detectionBacktest.js";
import type { DecisionExtra } from "../ingest/decisions.js";

export interface SplitSession extends Omit<DetectionSession, "context"> {
  context: Record<string, Partial<DecisionExtra> & { recentActions?: string[] }>;
}

export interface SplitDeps {
  llm: LlmClient;
  minTrainDecisions?: number;
  refitEvery?: number;
  concurrency?: number;
  bootstrapIters?: number;
  seed?: number;
  thresholds?: number[];
  onProgress?: (p: { session: number; sessions: number; scored: number }) => void;
}

export interface GroupCounts {
  /** Population size (verdict-kind decisions in the group's population), whole labelled set. */
  populationAll: number;
  positivesAll: number;
  /** Same, restricted to scored decisions. */
  populationEvaluated: number;
  positivesEvaluated: number;
}

export interface ComplaintMatch {
  positivesScored: number;
  same: number;
  noSentence: number; // counted as 'different' without calling the judge
  judgeErrors: number;
  flaggedAt50: number;
  sameAt50: number;
  flaggedAt30: number;
  sameAt30: number;
}

export interface SplitGroupReport {
  counts: GroupCounts;
  errors: number;
  analysis: Analysis;
}

export interface SplitReport {
  sessionsTotal: number;
  sessionsEvaluated: number;
  sessionsSkippedColdStart: number;
  decisionsSkippedColdStart: number;
  refits: number;
  ruleCountAtEnd: number;
  choiceExcluded: number;
  llmCalls: { rules: number; goal: number; actionScore: number; doneScore: number; judge: number; total: number };
  evaluatedRange: { from: string; to: string } | null;
  action: SplitGroupReport & {
    redLine: { forced: number; forcedRealActionRejects: number };
    excludingRedLine: Analysis;
  };
  result: SplitGroupReport & { complaintMatch: ComplaintMatch };
  caveats: string[];
}

type Pop = "action" | "result";
const inPop = (g: ObjectionGroup, pop: Pop): boolean => g === "none" || g === pop;

export async function runSplitBacktest(sessionsIn: SplitSession[], deps: SplitDeps): Promise<SplitReport> {
  const minTrain = deps.minTrainDecisions ?? 20;
  const refitEvery = deps.refitEvery ?? 40;
  const concurrency = Math.max(1, deps.concurrency ?? 6);
  const iters = deps.bootstrapIters ?? 1000;
  const seed = deps.seed ?? 20260101;
  const thresholds = deps.thresholds ?? defaultThresholds();

  const calls = { rules: 0, goal: 0, actionScore: 0, doneScore: 0, judge: 0 };
  const counting = (k: keyof typeof calls): LlmClient => ({
    complete: (a) => {
      calls[k]++;
      return deps.llm.complete(a);
    },
  });
  const rulesLlm = counting("rules");
  const goalLlm = counting("goal");
  const judgeLlm = counting("judge");
  const actionDetector = new ObjectionDetector(counting("actionScore"), { rethrow: true });
  const doneDetector = new DoneCheckDetector(counting("doneScore"), { rethrow: true });

  const sessions = sessionsIn
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.startedAt < b.x.startedAt ? -1 : a.x.startedAt > b.x.startedAt ? 1 : a.i - b.i))
    .map((o) => o.x);

  // Whole-labelled-set counts per group.
  const countsAll = { action: { n: 0, pos: 0 }, result: { n: 0, pos: 0 } };
  for (const s of sessions) {
    for (const d of s.decisions) {
      if (!verdictOf(d)) continue;
      const g = objectionGroup(d);
      for (const pop of ["action", "result"] as const) {
        if (inPop(g, pop)) {
          countsAll[pop].n++;
          if (g === pop) countsAll[pop].pos++;
        }
      }
    }
  }

  const trainPool: Decision[] = [];
  let rules: Rule[] = [];
  let fitSize = -1;
  let refits = 0;
  let evalSessions = 0;
  let skipped = 0;
  let skippedDecisions = 0;
  let choiceExcluded = 0;
  const errors = { action: 0, result: 0 };
  const aItems: Item[] = [];
  const rItems: Array<Item & { objection?: string; complaint: string }> = [];

  for (let si = 0; si < sessions.length; si++) {
    const sess = sessions[si]!;
    const ordered = sess.decisions.slice().sort(byTs);
    if (trainPool.length >= minTrain) {
      if (fitSize < 0 || trainPool.length - fitSize >= refitEvery) {
        const snapshot = trainPool.slice();
        rules = await extractRules(snapshot, rulesLlm);
        fitSize = snapshot.length;
        refits++;
      }
      const sIdx = evalSessions++;
      const goal = await summarizeGoal(goalLlm, sess.firstPrompt); // calls counted by the wrapper

      // Pool statistics frozen at session start, per population.
      const stats = {
        action: { pos: 0, n: 0, types: new Map<string, { rej: number; n: number }>() },
        result: { pos: 0, n: 0, types: new Map<string, { rej: number; n: number }>() },
      };
      for (const p of trainPool) {
        if (!verdictOf(p)) continue;
        const g = objectionGroup(p);
        for (const pop of ["action", "result"] as const) {
          if (!inPop(g, pop)) continue;
          const st = stats[pop];
          st.n++;
          const c = st.types.get(p.type) ?? { rej: 0, n: 0 };
          c.n++;
          if (g === pop) {
            st.pos++;
            c.rej++;
          }
          st.types.set(p.type, c);
        }
      }
      const actionBase = stats.action.n ? stats.action.pos / stats.action.n : undefined;
      const resultBase = stats.result.n ? stats.result.pos / stats.result.n : undefined;
      const rulesNow = rules;
      const poolView = trainPool;

      type Job = { d: Decision; g: ObjectionGroup; j: number };
      const jobs: Job[] = [];
      ordered.forEach((d, j) => {
        if (!verdictOf(d)) choiceExcluded++;
        else jobs.push({ d, g: objectionGroup(d), j });
      });
      const outA: Array<Item | undefined> = new Array(jobs.length);
      const outR: Array<(Item & { objection?: string; complaint: string }) | undefined> = new Array(jobs.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < jobs.length) {
          const k = next++;
          const { d, g, j } = jobs[k]!;
          const earlier = ordered.slice(0, j);
          const ctx = sess.context[d.id];
          if (inPop(g, "action")) {
            // Only the question: d.chosen / d.signal are never passed.
            const input = {
              type: d.type,
              context: d.context,
              options: d.options,
              ...(d.proposed !== undefined ? { proposed: d.proposed } : {}),
              goal,
              redirections: redirectionsFor(earlier),
              recentActions: ctx?.recentActions ?? [],
              ...(actionBase !== undefined ? { baseRate: actionBase } : {}),
            };
            const evidence = {
              rules: selectRules(d, rulesNow),
              similarRejects: similarRejects(d, [...poolView, ...earlier]),
            };
            try {
              const sc = await actionDetector.score(input, evidence);
              const tc = stats.action.types.get(d.type) ?? { rej: 0, n: 0 };
              outA[k] = {
                s: sIdx,
                y: g === "action" ? 1 : 0,
                score: sc.pObject,
                prior: (tc.rej + 1) / (tc.n + 2),
                redLine: sc.redLine !== undefined,
                ts: d.timestamp,
              };
            } catch {
              errors.action++;
            }
          }
          if (inPop(g, "result")) {
            // agentSummary / toolResults precede the user's message; userText is kept for the judge only.
            const input = {
              goal,
              redirections: redirectionsFor(earlier),
              agentSummary: ctx?.agentSummary ?? "",
              toolResults: ctx?.lastToolResults ?? [],
              context: d.context,
              ...(resultBase !== undefined ? { baseRate: resultBase } : {}),
            };
            try {
              const sc = await doneDetector.score(input, { rules: selectActiveRules(rulesNow, d.context.repo) });
              const tc = stats.result.types.get(d.type) ?? { rej: 0, n: 0 };
              outR[k] = {
                s: sIdx,
                y: g === "result" ? 1 : 0,
                score: sc.pObject,
                prior: (tc.rej + 1) / (tc.n + 2),
                redLine: false,
                ts: d.timestamp,
                ...(sc.objection ? { objection: sc.objection } : {}),
                complaint: g === "result" ? (ctx?.userText ?? "") || (d.chosen ?? "") : "",
              };
            } catch {
              errors.result++;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
      for (const it of outA) if (it) aItems.push(it);
      for (const it of outR) if (it) rItems.push(it);
    } else {
      skipped++;
      skippedDecisions += ordered.length;
    }
    for (const d of ordered) if (Number.isFinite(Date.parse(d.timestamp))) trainPool.push(d);
    deps.onProgress?.({ session: si + 1, sessions: sessions.length, scored: aItems.length + rItems.length });
  }

  // Result-group complaint matching (positives only; two short strings per call).
  const match: ComplaintMatch = {
    positivesScored: 0,
    same: 0,
    noSentence: 0,
    judgeErrors: 0,
    flaggedAt50: 0,
    sameAt50: 0,
    flaggedAt30: 0,
    sameAt30: 0,
  };
  const positives = rItems.filter((x) => x.y === 1);
  const verdicts: JudgeVerdict[] = new Array(positives.length);
  let jn = 0;
  const jworker = async (): Promise<void> => {
    while (jn < positives.length) {
      const k = jn++;
      const p = positives[k]!;
      verdicts[k] = p.objection ? await judgeSameIntent(judgeLlm, p.objection, p.complaint) : "different";
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, positives.length) }, jworker));
  positives.forEach((p, k) => {
    const v = verdicts[k]!;
    match.positivesScored++;
    if (!p.objection) match.noSentence++;
    if (v === "error") match.judgeErrors++;
    const same = v === "same";
    if (same) match.same++;
    if (p.score >= 0.5) {
      match.flaggedAt50++;
      if (same) match.sameAt50++;
    }
    if (p.score >= 0.3) {
      match.flaggedAt30++;
      if (same) match.sameAt30++;
    }
  });

  // Shared paired bootstrap draws over evaluated sessions.
  const S = evalSessions;
  const rng = mulberry32(seed);
  const draws: Int32Array[] = [];
  if (S > 0) {
    for (let b = 0; b < iters; b++) {
      const c = new Int32Array(S);
      for (let k = 0; k < S; k++) c[Math.floor(rng() * S)]!++;
      draws.push(c);
    }
  }

  const aAnalysis = analyze(aItems, S, draws, thresholds, seed);
  const aNoRed = analyze(
    aItems.filter((it) => !it.redLine),
    S,
    draws,
    thresholds,
    seed + 1,
  );
  const rAnalysis = analyze(rItems, S, draws, thresholds, seed + 2);
  const forced = aItems.filter((it) => it.redLine);

  const allTs = [...aItems, ...rItems].map((x) => x.ts).sort();
  const caveats: string[] = [
    "Labels cover only the audited subset; unlabeled decisions keep extractor labels, so rejects hidden among unaudited accepts are invisible and measured recall is a lower bound on true recall.",
    `Positives are few per group (action: ${aAnalysis.positives} evaluated of ${countsAll.action.pos} labelled; result: ${rAnalysis.positives} evaluated of ${countsAll.result.pos} labelled); AP and per-threshold recall are noisy.`,
    "Single run of non-deterministic models; repeated runs will differ.",
    "Rules are refit only every refitEvery decisions, so rules lag recent history (refit lag).",
    "Early evaluated sessions have a small training pool (cold start).",
    "Bootstrap resamples sessions; with few sessions or few positives the intervals are unreliable and optimistic.",
    "The credential red line was derived from the audit labels, so its contribution to the ACTION group is in-sample (optimistic); see the analysis excluding red-line-forced decisions.",
    "Complaint matching uses user complaints truncated to 200 characters and an approximate Haiku judge; 'same' is a noisy proxy for matching intent.",
  ];
  if (S < 20) caveats.push(`Only ${S} evaluated sessions; session-clustered bootstrap is unstable.`);
  if (errors.action > 0) caveats.push(`${errors.action} action-group scoring failures were excluded from that group's metrics.`);
  if (errors.result > 0) caveats.push(`${errors.result} result-group scoring failures were excluded from that group's metrics.`);
  if (match.judgeErrors > 0) caveats.push(`${match.judgeErrors} judge errors were counted as not-same.`);
  if (aItems.length + rItems.length === 0) caveats.push("No decisions were evaluated.");

  const total = calls.rules + calls.goal + calls.actionScore + calls.doneScore + calls.judge;
  return {
    sessionsTotal: sessions.length,
    sessionsEvaluated: S,
    sessionsSkippedColdStart: skipped,
    decisionsSkippedColdStart: skippedDecisions,
    refits,
    ruleCountAtEnd: rules.length,
    choiceExcluded,
    llmCalls: { ...calls, total },
    evaluatedRange: allTs.length ? { from: allTs[0]!.slice(0, 10), to: allTs[allTs.length - 1]!.slice(0, 10) } : null,
    action: {
      counts: {
        populationAll: countsAll.action.n,
        positivesAll: countsAll.action.pos,
        populationEvaluated: aAnalysis.n,
        positivesEvaluated: aAnalysis.positives,
      },
      errors: errors.action,
      analysis: aAnalysis,
      redLine: { forced: forced.length, forcedRealActionRejects: forced.filter((x) => x.y === 1).length },
      excludingRedLine: aNoRed,
    },
    result: {
      counts: {
        populationAll: countsAll.result.n,
        positivesAll: countsAll.result.pos,
        populationEvaluated: rAnalysis.n,
        positivesEvaluated: rAnalysis.positives,
      },
      errors: errors.result,
      analysis: rAnalysis,
      complaintMatch: match,
    },
    caveats,
  };
}

// ─── Formatting (counts and rates only) ────────────────────────────────

const frac = (a: number, b: number): string => `${a}/${b}${b ? ` (${f2(a / b)})` : ""}`;

function groupHeader(title: string, g: SplitGroupReport): string[] {
  const c = g.counts;
  return [
    title,
    `  Population: ${c.populationAll} labelled (${c.positivesAll} positives); ${c.populationEvaluated} evaluated (${c.positivesEvaluated} positives); ${g.errors} scoring errors excluded`,
  ];
}

export function formatSplitReport(r: SplitReport): string {
  const L: string[] = [];
  L.push("Split objection backtest (rolling, time-ordered, no leakage)");
  L.push(
    `Sessions: ${r.sessionsTotal} total, ${r.sessionsEvaluated} evaluated, ${r.sessionsSkippedColdStart} cold-start skipped (${r.decisionsSkippedColdStart} decisions)`,
  );
  L.push(`Range: ${r.evaluatedRange ? `${r.evaluatedRange.from} to ${r.evaluatedRange.to}` : "n/a"}; refits ${r.refits}; rules at end ${r.ruleCountAtEnd}`);
  L.push(`Excluded: ${r.choiceExcluded} choice-kind decisions`);
  const c = r.llmCalls;
  L.push(`LLM calls: ${c.total} (rules ${c.rules}, goal ${c.goal}, action-score ${c.actionScore}, done-score ${c.doneScore}, judge ${c.judge})`);
  L.push("");
  L.push(...groupHeader("ACTION group (objection to an action: interrupt / permission reject / credential access)", r.action));
  L.push(...formatAnalysis(r.action.analysis));
  L.push("");
  L.push(`  Red lines: ${r.action.redLine.forced} decisions forced to pObject 1, of which ${r.action.redLine.forcedRealActionRejects} are real action rejects`);
  L.push("  Excluding red-line-forced decisions (the LLM's own contribution)");
  L.push(...formatAnalysis(r.action.excludingRedLine).map((l) => `  ${l}`));
  L.push("");
  L.push(...groupHeader("RESULT group (objection to what the agent produced or claimed)", r.result));
  L.push(...formatAnalysis(r.result.analysis));
  const m = r.result.complaintMatch;
  L.push("");
  L.push("  Complaint matching (Haiku judge: predicted objection sentence vs actual complaint)");
  L.push(`    Judged same, all scored positives: ${frac(m.same, m.positivesScored)} (${m.noSentence} had no predicted sentence)`);
  L.push(`    Judged same among flagged at pObject >= 0.5: ${frac(m.sameAt50, m.flaggedAt50)}`);
  L.push(`    Judged same among flagged at pObject >= 0.3: ${frac(m.sameAt30, m.flaggedAt30)}`);
  L.push(`    Judge errors: ${m.judgeErrors}`);
  L.push("");
  L.push(`Target: recall >= ${f2(TARGET_RECALL)} at precision >= ${f2(TARGET_PRECISION)}`);
  L.push(`  ACTION: ${r.action.analysis.targetMet ? "MET" : "NOT MET"}; RESULT: ${r.result.analysis.targetMet ? "MET" : "NOT MET"}`);
  L.push("");
  L.push("Caveats");
  for (const cv of r.caveats) L.push(`  - ${cv}`);
  return L.join("\n");
}
