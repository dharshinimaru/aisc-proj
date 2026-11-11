/** Load collected PR records into per-reviewer chronological histories. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deriveLabel, type DropReason } from "./labels.js";
import type { PrRecord, RawReview, ReviewEvent } from "./types.js";

/** Skips blank lines and a torn final line (a collector may be appending while we read). */
function parseLine(line: string): PrRecord | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as PrRecord;
  } catch {
    return null;
  }
}

/**
 * perRepoCap: use only the first N unique PRs of each repo file. Collection appends newest PRs first and
 * deepening appends older ones after them, so a cap pins a reproducible snapshot while the cache keeps growing.
 */
export function loadPrRecords(dir: string, perRepoCap = Infinity): PrRecord[] {
  const pd = join(dir, "prs");
  if (!existsSync(pd)) return [];
  const out: PrRecord[] = [];
  for (const f of readdirSync(pd).sort()) {
    if (!f.endsWith(".jsonl")) continue;
    const seen = new Set<number>();
    for (const line of readFileSync(join(pd, f), "utf8").split("\n")) {
      const rec = parseLine(line);
      if (!rec || seen.has(rec.number)) continue;
      if (seen.size >= perRepoCap) break;
      seen.add(rec.number);
      out.push(rec);
    }
  }
  return out;
}

export interface LabelStats {
  labeled: number;
  approved: number;
  notApproved: number;
  dropped: Record<DropReason, number>;
}

/** One ReviewEvent per (reviewer, PR), labelled by labels.ts. PR features exclude reviews, so no outcome leaks into them. */
export function toEvents(prs: PrRecord[], stats?: LabelStats): ReviewEvent[] {
  const events: ReviewEvent[] = [];
  for (const { reviews, commitDates, createdAt: _c, ...features } of prs) {
    const by = new Map<string, RawReview[]>();
    for (const r of reviews) {
      const l = by.get(r.reviewer);
      if (l) l.push(r);
      else by.set(r.reviewer, [r]);
    }
    for (const [reviewer, rs] of by) {
      const res = deriveLabel(rs, commitDates ?? []);
      if ("dropped" in res) {
        if (stats) stats.dropped[res.dropped]++;
        continue;
      }
      if (stats) {
        stats.labeled++;
        if (res.labeled.label === "approved") stats.approved++;
        else stats.notApproved++;
      }
      events.push({ reviewer, ts: res.labeled.ts, label: res.labeled.label, pr: features });
    }
  }
  return events;
}

/** Chronological (ts, then repo/number for stable ties) history per reviewer with ≥ minReviews events. */
export function reviewerHistories(
  events: ReviewEvent[],
  minReviews: number,
  /** Reviewers who (almost) always approve make calibration degenerate; require some not_approved labels. */
  minMinority = 0,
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
    if (list.filter((e) => e.label === "not_approved").length < minMinority) continue;
    list.sort(
      (a, b) =>
        a.ts.localeCompare(b.ts) || a.pr.repo.localeCompare(b.pr.repo) || a.pr.number - b.pr.number,
    );
    out.set(r, list);
  }
  return out;
}

/** Stream every cached repo file into labelled events without holding all PR records in memory. */
export function loadEvents(dir: string, stats?: LabelStats, perRepoCap = Infinity): ReviewEvent[] {
  const pd = join(dir, "prs");
  if (!existsSync(pd)) return [];
  const events: ReviewEvent[] = [];
  for (const f of readdirSync(pd).sort()) {
    if (!f.endsWith(".jsonl")) continue;
    // A run killed between appending a page and saving its cursor re-fetches that page on resume.
    const seen = new Set<number>();
    for (const line of readFileSync(join(pd, f), "utf8").split("\n")) {
      const rec = parseLine(line);
      if (!rec || seen.has(rec.number)) continue;
      if (seen.size >= perRepoCap) break;
      seen.add(rec.number);
      events.push(...toEvents([rec], stats));
    }
  }
  return events;
}

export function newLabelStats(): LabelStats {
  return { labeled: 0, approved: 0, notApproved: 0, dropped: { approved_then_requested: 0, no_verdict: 0 } };
}

export function countQualifying(dir: string, minReviews: number, minMinority = 0): number {
  return reviewerHistories(loadEvents(dir), minReviews, minMinority).size;
}
