/**
 * Metrics for `personify status` (Track C), computed from shadow records in the store.
 * Counts only; no text. All functions are read-only and never throw (empty metrics on error).
 *
 * Definitions (see shadow.ts for how records are written):
 *  - done-claim: a stop record with stop_hook_active=0 that was not a question (ask=1). The
 *    follow-up stop after a done-check block (stop_hook_active=1) is not a new claim.
 *  - block: a done-claim where the done-check blocked (blocked=1).
 *  - result-objection: a done-claim whose next user message was labeled "reject". Rates need
 *    `labeled` (claims with accept/reject/noise) as denominator; unlabeled claims are still pending.
 *  - credential escalation: a record with a red_line tag other than none.
 *  - labels: accept/reject/noise over records with dist=0 only (the record nearest the message).
 */
import type { Decision } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";

export interface ObjectionCounts {
  claims: number;
  /** Claims whose next message has been labeled. */
  labeled: number;
  objections: number;
}

export interface Metrics {
  doneClaims: number;
  doneCheckBlocks: number;
  objectionsAfterDoneClaim: { withBlock: ObjectionCounts; withoutBlock: ObjectionCounts };
  credentialEscalations: number;
  /** dist=0 shadow records by label. */
  labels: { accept: number; reject: number; noise: number };
}

export interface MetricsSummary {
  overall: Metrics;
  sessions: Array<{ sessionId: string } & Metrics>;
}

const TASK_PREFIX = "task_";
const SHADOW_PREFIX = "shadow:";

export function emptyMetrics(): Metrics {
  const o = (): ObjectionCounts => ({ claims: 0, labeled: 0, objections: 0 });
  return {
    doneClaims: 0,
    doneCheckBlocks: 0,
    objectionsAfterDoneClaim: { withBlock: o(), withoutBlock: o() },
    credentialEscalations: 0,
    labels: { accept: 0, reject: 0, noise: 0 },
  };
}

function compute(records: Decision[]): Metrics {
  const m = emptyMetrics();
  for (const d of records) {
    const o = d.options;
    if (o.some((t) => t.startsWith("red_line=") && t !== "red_line=none")) m.credentialEscalations++;
    if (d.chosen === "accept" || d.chosen === "reject" || d.chosen === "noise") {
      if (o.includes("dist=0")) m.labels[d.chosen]++;
    }
    if (o.includes("kind=stop") && o.includes("stop_hook_active=0") && !o.includes("ask=1")) {
      const blocked = o.includes("blocked=1");
      m.doneClaims++;
      if (blocked) m.doneCheckBlocks++;
      const c = blocked ? m.objectionsAfterDoneClaim.withBlock : m.objectionsAfterDoneClaim.withoutBlock;
      c.claims++;
      if (d.chosen === "accept" || d.chosen === "reject" || d.chosen === "noise") c.labeled++;
      if (d.chosen === "reject") c.objections++;
    }
  }
  return m;
}

const shadowRecords = (store: Store): Decision[] => {
  try {
    return store.listDecisions().filter((d) => d.id.startsWith(SHADOW_PREFIX));
  } catch {
    return [];
  }
};

const sessionOf = (d: Decision): string => (d.taskId ?? "").startsWith(TASK_PREFIX) ? d.taskId!.slice(TASK_PREFIX.length) : "";

export function sessionMetrics(store: Store, sessionId: string): Metrics {
  return compute(shadowRecords(store).filter((d) => sessionOf(d) === sessionId));
}

export function overallMetrics(store: Store): Metrics {
  return compute(shadowRecords(store));
}

/** Overall plus one entry per session (sorted by session id). */
export function metricsSummary(store: Store): MetricsSummary {
  const records = shadowRecords(store);
  const by = new Map<string, Decision[]>();
  for (const d of records) {
    const s = sessionOf(d);
    if (s) (by.get(s) ?? by.set(s, []).get(s)!).push(d);
  }
  return {
    overall: compute(records),
    sessions: [...by].sort(([a], [b]) => a.localeCompare(b)).map(([sessionId, ds]) => ({ sessionId, ...compute(ds) })),
  };
}
