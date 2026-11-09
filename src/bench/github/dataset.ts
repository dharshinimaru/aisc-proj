/** Load collected PR records into per-reviewer chronological histories. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PrRecord, ReviewEvent } from "./types.js";

export function loadPrRecords(dir: string): PrRecord[] {
  const pd = join(dir, "prs");
  if (!existsSync(pd)) return [];
  const out: PrRecord[] = [];
  for (const f of readdirSync(pd).sort()) {
    if (!f.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(pd, f), "utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line) as PrRecord);
    }
  }
  return out;
}

/** Flatten to one ReviewEvent per (reviewer, PR). PR features exclude reviews, so no outcome leaks into them. */
export function toEvents(prs: PrRecord[]): ReviewEvent[] {
  const events: ReviewEvent[] = [];
  for (const { reviews, createdAt: _c, ...features } of prs) {
    for (const r of reviews) {
      events.push({
        reviewer: r.reviewer,
        ts: r.submittedAt,
        label: r.state === "APPROVED" ? "approved" : "changes_requested",
        pr: features,
      });
    }
  }
  return events;
}

/** Chronological (ts, then repo/number for stable ties) history per reviewer with ≥ minReviews events. */
export function reviewerHistories(
  events: ReviewEvent[],
  minReviews: number,
  /** Reviewers who (almost) never request changes make calibration degenerate; require some minority-class labels. */
  minChangesRequested = 0,
): Map<string, ReviewEvent[]> {
  const by = new Map<string, ReviewEvent[]>();
  for (const e of events) {
    const l = by.get(e.reviewer);
    if (l) l.push(e);
    else by.set(e.reviewer, [e]);
  }
  const out = new Map<string, ReviewEvent[]>();
  for (const [r, list] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
    if (list.length < minReviews) continue;
    if (list.filter((e) => e.label === "changes_requested").length < minChangesRequested) continue;
    list.sort(
      (a, b) =>
        a.ts.localeCompare(b.ts) || a.pr.repo.localeCompare(b.pr.repo) || a.pr.number - b.pr.number,
    );
    out.set(r, list);
  }
  return out;
}

export function countQualifying(dir: string, minReviews: number, minChangesRequested = 0): number {
  return reviewerHistories(toEvents(loadPrRecords(dir)), minReviews, minChangesRequested).size;
}
