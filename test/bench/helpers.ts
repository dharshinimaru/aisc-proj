import type { BenchLlm, LlmRequest } from "../../src/bench/github/llm.js";
import type { PrFeatures, ReviewEvent } from "../../src/bench/github/types.js";

export function pr(n: number, over: Partial<PrFeatures> = {}): PrFeatures {
  return {
    repo: "o/r",
    number: n,
    title: `Change ${n}`,
    summary: "desc",
    additions: 10,
    deletions: 1,
    changedFiles: 1,
    authorAssociation: "MEMBER",
    labels: [],
    ...over,
  };
}
export function ev(n: number, label: ReviewEvent["label"], over: Partial<PrFeatures> = {}, ts?: string): ReviewEvent {
  return { reviewer: "bob", ts: ts ?? `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`, label, pr: pr(n, over) };
}

/** Mock LLM: records requests, answers with a fixed p (or custom text). */
export function mockLlm(reply: (req: LlmRequest) => string = () => '{"p_approve": 0.9}') {
  const requests: LlmRequest[] = [];
  const llm: BenchLlm = {
    async complete(req) {
      requests.push(req);
      return { text: reply(req), inputTokens: 1000, outputTokens: 20, latencyMs: 5 };
    },
  };
  return { llm, requests };
}


import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Write a repo's PR file under `dir/prs` with the given reviewers; reviewer i requests changes on every `crEvery[i]`-th PR. */
export function writePrFixture(dir: string, repo: string, titlePrefix: string, reviewers: { name: string; crEvery: number }[], count = 80): void {
  mkdirSync(join(dir, "prs"), { recursive: true });
  const prs = Array.from({ length: count }, (_, i) => ({
    repo,
    number: i + 1,
    title: `${titlePrefix} ${i}`,
    summary: "s",
    additions: 10 + i,
    deletions: 1,
    changedFiles: 1 + (i % 7),
    authorAssociation: "MEMBER",
    labels: i % 4 === 0 ? ["risky"] : [],
    createdAt: `2026-02-${String(1 + Math.floor(i / 4)).padStart(2, "0")}T00:00:00Z`,
    commitDates: [] as string[],
    reviews: reviewers.map((r, w) => ({
      reviewer: r.name,
      state: i % r.crEvery === 0 ? "CHANGES_REQUESTED" : "APPROVED",
      submittedAt: `2026-02-${String(1 + Math.floor(i / 4)).padStart(2, "0")}T0${w + 1}:00:00Z`,
    })),
  }));
  writeFileSync(join(dir, "prs", `${repo.replace("/", "__")}.jsonl`), prs.map((p) => JSON.stringify(p)).join("\n") + "\n");
}
