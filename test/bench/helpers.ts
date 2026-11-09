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

