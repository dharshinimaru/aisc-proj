/** Data model for the GitHub PR review benchmark. */

export type ReviewLabel = "approved" | "changes_requested";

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

/** One reviewer's first decisive verdict on one PR. */
export interface ReviewEvent {
  reviewer: string;
  ts: string; // ISO submittedAt
  label: ReviewLabel;
  pr: PrFeatures;
}

/** What collect.ts stores per PR (decisive, non-bot, non-self reviews only). */
export interface PrRecord extends PrFeatures {
  createdAt: string;
  reviews: { reviewer: string; state: "APPROVED" | "CHANGES_REQUESTED"; submittedAt: string }[];
}

export interface CollectState {
  repos: string[];
  progress: Record<string, { cursor: string | null; done: boolean; prs: number; error?: string }>;
}
