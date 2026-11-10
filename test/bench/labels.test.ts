import { describe, expect, it } from "vitest";
import { deriveLabel } from "../../src/bench/github/labels.js";
import { newLabelStats, reviewerHistories, toEvents } from "../../src/bench/github/dataset.js";
import type { PrRecord, RawReview } from "../../src/bench/github/types.js";

const t = (h: number) => `2026-03-01T${String(h).padStart(2, "0")}:00:00Z`;
const rv = (state: RawReview["state"], h: number, substantive?: boolean): RawReview => ({
  reviewer: "bob",
  state,
  submittedAt: t(h),
  ...(substantive === undefined ? {} : { substantive }),
});

describe("deriveLabel", () => {
  it("CHANGES_REQUESTED → not_approved at that review, even if approved later", () => {
    expect(deriveLabel([rv("CHANGES_REQUESTED", 1), rv("APPROVED", 5)], [])).toEqual({ labeled: { label: "not_approved", ts: t(1) } });
    expect(deriveLabel([rv("CHANGES_REQUESTED", 1)], [])).toEqual({ labeled: { label: "not_approved", ts: t(1) } });
  });

  it("substantive comment followed by new author commits before approval → not_approved", () => {
    expect(deriveLabel([rv("COMMENTED", 1, true), rv("APPROVED", 9)], [t(4)])).toEqual({ labeled: { label: "not_approved", ts: t(1) } });
  });

  it("…also when the reviewer never approves", () => {
    expect(deriveLabel([rv("COMMENTED", 1, true)], [t(4)])).toEqual({ labeled: { label: "not_approved", ts: t(1) } });
  });

  it("substantive comment but commits only after the approval → approved", () => {
    expect(deriveLabel([rv("COMMENTED", 1, true), rv("APPROVED", 3)], [t(4)])).toEqual({ labeled: { label: "approved", ts: t(3) } });
  });

  it("substantive comment with no new commits, then approval → approved", () => {
    expect(deriveLabel([rv("COMMENTED", 1, true), rv("APPROVED", 3)], [t(0)])).toEqual({ labeled: { label: "approved", ts: t(3) } });
  });

  it("non-substantive comment followed by commits is not a request", () => {
    expect(deriveLabel([rv("COMMENTED", 1, false), rv("APPROVED", 9)], [t(4)])).toEqual({ labeled: { label: "approved", ts: t(9) } });
  });

  it("comment after approval never makes a request (only CHANGES_REQUESTED does)", () => {
    expect(deriveLabel([rv("APPROVED", 1), rv("COMMENTED", 3, true)], [t(5)])).toEqual({ labeled: { label: "approved", ts: t(1) } });
  });

  it("approved then CHANGES_REQUESTED later → dropped, not labelled approved", () => {
    expect(deriveLabel([rv("APPROVED", 1), rv("CHANGES_REQUESTED", 3)], [])).toEqual({ dropped: "approved_then_requested" });
  });

  it("only non-qualifying comments and no approval → dropped", () => {
    expect(deriveLabel([rv("COMMENTED", 1, true)], [t(0)])).toEqual({ dropped: "no_verdict" });
    expect(deriveLabel([rv("COMMENTED", 1, false)], [t(5)])).toEqual({ dropped: "no_verdict" });
  });

  it("is order-independent in its input", () => {
    expect(deriveLabel([rv("APPROVED", 9), rv("COMMENTED", 1, true)], [t(4)])).toEqual({ labeled: { label: "not_approved", ts: t(1) } });
  });
});

describe("toEvents / reviewerHistories with the new labels", () => {
  const pr = (n: number, reviews: RawReview[], commitDates: string[]): PrRecord => ({
    repo: "o/r", number: n, title: `t${n}`, summary: "", additions: 1, deletions: 1, changedFiles: 1,
    authorAssociation: "NONE", labels: [], createdAt: t(0), reviews, commitDates,
  });
  it("labels each reviewer separately, counts drops, and feeds the minority filter", () => {
    const prs = [
      pr(1, [{ ...rv("COMMENTED", 1, true) }, { ...rv("APPROVED", 9) }, { ...rv("APPROVED", 2), reviewer: "amy" }], [t(4)]),
      pr(2, [rv("APPROVED", 1), rv("CHANGES_REQUESTED", 3)], []),
      pr(3, [rv("APPROVED", 1)], []),
    ];
    const stats = newLabelStats();
    const ev = toEvents(prs, stats);
    expect(ev.map((e) => `${e.reviewer}:${e.pr.number}:${e.label}`).sort()).toEqual(["amy:1:approved", "bob:1:not_approved", "bob:3:approved"]);
    expect(stats).toMatchObject({ labeled: 3, approved: 2, notApproved: 1, dropped: { approved_then_requested: 1, no_verdict: 0 } });
    expect([...reviewerHistories(ev, 1, 1).keys()]).toEqual(["bob"]);
    expect([...reviewerHistories(ev, 1, 0).keys()]).toEqual(["amy", "bob"]);
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEvents, loadPrRecords } from "../../src/bench/github/dataset.js";

describe("resume safety", () => {
  it("ignores a page that was appended twice after an interrupted run", () => {
    const dir = mkdtempSync(join(tmpdir(), "dup-"));
    mkdirSync(join(dir, "prs"));
    const rec = { repo: "o/r", number: 7, title: "t", summary: "", additions: 1, deletions: 1, changedFiles: 1, authorAssociation: "NONE", labels: [], createdAt: t(0), commitDates: [], reviews: [rv("APPROVED", 1)] };
    const line = JSON.stringify(rec);
    writeFileSync(join(dir, "prs", "o__r.jsonl"), `${line}\n${line}\n`);
    expect(loadPrRecords(dir)).toHaveLength(1);
    expect(loadEvents(dir)).toHaveLength(1);
  });
  it("loadCap keeps the first N unique PRs of each file (a snapshot that survives later deepening)", () => {
    const dir = mkdtempSync(join(tmpdir(), "cap-"));
    mkdirSync(join(dir, "prs"));
    const mk = (n: number) => JSON.stringify({ repo: "o/r", number: n, title: "t", summary: "", additions: 1, deletions: 1, changedFiles: 1, authorAssociation: "NONE", labels: [], createdAt: t(0), commitDates: [], reviews: [rv("APPROVED", 1)] });
    // 3 original PRs, one re-appended page duplicate, then 2 "deepened" older PRs
    writeFileSync(join(dir, "prs", "o__r.jsonl"), [mk(9), mk(8), mk(7), mk(7), mk(6), mk(5)].join("\n") + "\n");
    expect(loadPrRecords(dir, 3).map((p) => p.number)).toEqual([9, 8, 7]);
    expect(loadEvents(dir, undefined, 3)).toHaveLength(3);
    expect(loadPrRecords(dir).map((p) => p.number)).toEqual([9, 8, 7, 6, 5]);
  });
});
