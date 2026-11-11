/**
 * Label derivation for one (reviewer, PR) pair.
 *
 *  Let A = the reviewer's first APPROVED review (if any).
 *  A *request* is a review by the reviewer, submitted before A (or any time if there is no A), that is
 *    - CHANGES_REQUESTED, or
 *    - COMMENTED with ≥ 1 substantive comment, followed by a new author commit before A
 *      (or, with no A, any later author commit).
 *
 *  - earliest request exists            → "not_approved", ts = that review's submittedAt
 *  - else A exists and the reviewer made no CHANGES_REQUESTED after A → "approved", ts = A.submittedAt
 *  - else (approved, then requested changes later; or only non-substantive comments) → no label (dropped)
 *
 * The comment+commits rule uses the reviewer's own comment followed by *author* activity, so a
 * comment that was answered in the thread without code changes is not counted as a request.
 */
import type { RawReview, ReviewLabel } from "./types.js";

export interface Labeled {
  label: ReviewLabel;
  ts: string;
}

export type DropReason = "approved_then_requested" | "no_verdict";

export function deriveLabel(
  reviews: RawReview[],
  commitDates: string[],
): { labeled: Labeled } | { dropped: DropReason } {
  const rs = [...reviews].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const approval = rs.find((r) => r.state === "APPROVED");
  const before = (r: RawReview) => !approval || r.submittedAt < approval.submittedAt;

  const newCommitBetween = (from: string, until: string | undefined) =>
    commitDates.some((c) => c > from && (until === undefined || c < until));

  const request = rs.find(
    (r) =>
      before(r) &&
      (r.state === "CHANGES_REQUESTED" ||
        (r.state === "COMMENTED" && r.substantive === true && newCommitBetween(r.submittedAt, approval?.submittedAt))),
  );
  if (request) return { labeled: { label: "not_approved", ts: request.submittedAt } };

  if (approval) {
    const laterRequest = rs.some((r) => r.state === "CHANGES_REQUESTED" && r.submittedAt > approval.submittedAt);
    if (laterRequest) return { dropped: "approved_then_requested" };
    return { labeled: { label: "approved", ts: approval.submittedAt } };
  }
  return { dropped: "no_verdict" };
}
