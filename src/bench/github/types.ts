/** Data model for the GitHub PR review benchmark. */

/**
 * "not_approved" = the reviewer did not approve this round: they requested changes, or left a
 * substantive comment that was followed by new author commits before they approved.
 * "approved"     = they approved and never requested changes afterwards.
 * See labels.ts for the exact derivation.
 */
export type ReviewLabel = "approved" | "not_approved";

export interface PrFeatures {
  repo: string; // owner/name
  number: number;
  title: string;
  /** First ~280 chars of the PR description, whitespace-collapsed. No LLM involved. */
  summary: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** GitHub authorAssociation of the PR author: MEMBER, CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR, NONE, … */
  authorAssociation: string;
  labels: string[];
}

/** One reviewer's labelled outcome on one PR; ts is when the deciding review was submitted. */
export interface ReviewEvent {
  reviewer: string;
  ts: string; // ISO submittedAt
  label: ReviewLabel;
  pr: PrFeatures;
}

export type ReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";

/** Raw review facts as collected (non-bot, non-self). Labels are derived later, so rules can change without recollecting. */
export interface RawReview {
  reviewer: string;
  state: ReviewState;
  submittedAt: string;
  /** COMMENTED only: the review left at least one substantive comment (see collect.ts isSubstantive). */
  substantive?: boolean;
}

export interface PrRecord extends PrFeatures {
  createdAt: string;
  reviews: RawReview[];
  /** authoredDate of the PR's non-merge commits (last 60), ascending. Rebases keep authoredDate, so these mark real new work. */
  commitDates: string[];
}

export interface CollectState {
  repos: string[];
  progress: Record<string, { cursor: string | null; done: boolean; prs: number; error?: string; /** no more PRs exist; false/absent means done only because maxPrsPerRepo was reached */ exhausted?: boolean }>;
}
