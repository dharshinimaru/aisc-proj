/**
 * Verified user state for the Personify predictor.
 *
 * A candidate lesson is a (predicate → verdict) pattern mined from the reviewer's *past* reviews.
 * It enters user state only after repeat outcomes confirm it (CLAUDE.md "Verification before
 * learning"): support ≥ 3 and contradictions ≤ 1/3 of support. On top of that we require the
 * pattern to be informative: its precision must beat the reviewer's base rate for that verdict
 * by ≥ 0.10, otherwise "approves PRs touching docs" is just "approves PRs".
 */
import type { UserStateSnapshot } from "../../shared/decision.js";
import type { PrFeatures, ReviewEvent } from "./types.js";

export const MIN_SUPPORT = 3;
export const MAX_CONTRADICTION_RATIO = 1 / 3;
export const MIN_LIFT = 0.1;
export const MAX_LESSONS = 6;
export const BENCH_DOMAIN = "code_review";

interface Predicate {
  id: string;
  text: string;
  test: (p: PrFeatures) => boolean;
}

const KEYWORDS = ["wip", "draft", "revert", "bump", "refactor", "docs", "typo", "test", "fix", "feat", "chore", "deps"];

const titleWords = (t: string): string[] => t.toLowerCase().match(/[a-z]+/g) ?? [];

function sizeBucket(p: PrFeatures): string {
  const n = p.additions + p.deletions;
  return n < 20 ? "tiny (<20 lines)" : n < 100 ? "small (20-99 lines)" : n < 500 ? "medium (100-499 lines)" : n < 2000 ? "large (500-1999 lines)" : "huge (2000+ lines)";
}
function filesBucket(p: PrFeatures): string {
  return p.changedFiles <= 1 ? "1 file" : p.changedFiles <= 5 ? "2-5 files" : p.changedFiles <= 20 ? "6-20 files" : "more than 20 files";
}

/** Predicates relevant to a set of PRs (labels, repos and associations are data-driven). */
function predicatesFor(prs: PrFeatures[]): Predicate[] {
  const out: Predicate[] = [];
  const seen = new Set<string>();
  const add = (id: string, text: string, test: (p: PrFeatures) => boolean) => {
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ id, text, test });
    }
  };
  for (const p of prs) {
    const s = sizeBucket(p);
    add(`size:${s}`, `the PR is ${s}`, (x) => sizeBucket(x) === s);
    const f = filesBucket(p);
    add(`files:${f}`, `the PR touches ${f}`, (x) => filesBucket(x) === f);
    add(`assoc:${p.authorAssociation}`, `the author's relation to the repo is ${p.authorAssociation}`, (x) => x.authorAssociation === p.authorAssociation);
    add(`repo:${p.repo}`, `the PR is in ${p.repo}`, (x) => x.repo === p.repo);
    for (const l of p.labels) add(`label:${l}`, `the PR is labeled "${l}"`, (x) => x.labels.includes(l));
    const words = titleWords(p.title);
    for (const w of words) {
      if (KEYWORDS.includes(w)) add(`kw:${w}`, `the title mentions "${w}"`, (x) => titleWords(x.title).includes(w));
    }
  }
  return out;
}

export interface MinedLesson {
  text: string;
  support: number;
  contradictions: number;
  verified: boolean;
}

/** Mine verified lessons from past reviews (chronologically earlier than whatever will be predicted). */
export function mineLessons(history: ReviewEvent[]): MinedLesson[] {
  if (history.length === 0) return [];
  const cr = history.filter((e) => e.label === "changes_requested").length;
  const baseRate = { changes_requested: cr / history.length, approved: 1 - cr / history.length };
  const lessons: MinedLesson[] = [];
  for (const pred of predicatesFor(history.map((e) => e.pr))) {
    let nCr = 0;
    let nAp = 0;
    for (const e of history) {
      if (!pred.test(e.pr)) continue;
      if (e.label === "changes_requested") nCr++;
      else nAp++;
    }
    for (const label of ["changes_requested", "approved"] as const) {
      const support = label === "changes_requested" ? nCr : nAp;
      const contradictions = label === "changes_requested" ? nAp : nCr;
      if (support < MIN_SUPPORT || contradictions > support * MAX_CONTRADICTION_RATIO) continue;
      const precision = support / (support + contradictions);
      if (precision < baseRate[label] + MIN_LIFT) continue;
      lessons.push({
        text: `${label === "approved" ? "Approves" : "Requests changes on"} PRs when ${pred.text}`,
        support,
        contradictions,
        verified: true,
      });
    }
  }
  lessons.sort((a, b) => b.support - a.support || a.contradictions - b.contradictions || a.text.localeCompare(b.text));
  return lessons.slice(0, MAX_LESSONS);
}

export function userStateFrom(user: string, history: ReviewEvent[], now = new Date()): UserStateSnapshot | null {
  const lessons = mineLessons(history);
  if (lessons.length === 0) return null;
  return {
    user,
    domain: BENCH_DOMAIN,
    preferences: lessons,
    recent_decision_ids: [],
    stated_goals: [],
    updated_at: now.toISOString(),
  };
}
