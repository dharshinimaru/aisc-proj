/**
 * LLM seam for the benchmark: returns usage + latency, caches responses on disk (so reruns and
 * resumed runs cost nothing) and enforces a hard USD budget on *new* spend.
 *
 * Request shape follows src/engine/llm.ts: no sampling params, no prefill, no forced tool_choice.
 * Prices are first-party $/MTok (prompts ≤100K tokens), cached 2026-10-06.
 */
import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface LlmRequest {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
}
export interface LlmResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}
export interface BenchLlm {
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export const PRICES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const p = PRICES[model];
  if (!p) throw new Error(`no price for model ${model}`);
  return (inputTokens * p.in + outputTokens * p.out) / 1e6;
}

/**
 * Characters per input token used by dry-run cost estimates. Calibrated against a real run: the cap-200 rerun
 * spent $14.9984 on 6,867 calls where the estimate at 3.5 chars/token predicted $0.00142 per call but the
 * measured cost was $0.00218 per call (1.54x), i.e. about 2.3 chars/token on these prompts (titles, labels, dates).
 */
export const EST_CHARS_PER_TOKEN = 2.3;

export class BudgetExceededError extends Error {
  constructor(public spent: number, public max: number) {
    super(`benchmark budget exhausted: $${spent.toFixed(4)} of $${max.toFixed(2)}`);
  }
}

/**
 * An hour-long benchmark must survive a network blip (DNS, wifi). The SDK already retries a few
 * times with short backoff; on top of that, keep retrying connection-level failures for a few minutes.
 * API errors (4xx/5xx with a status) are not retried here — the SDK handles the retryable ones.
 */
export async function withNetworkRetry<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 8): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof Anthropic.APIConnectionError) || i >= attempts - 1) throw e;
      await sleep(Math.min(60_000, 5_000 * 2 ** i));
    }
  }
}

export function createAnthropicBenchLlm(apiKey: string | undefined = process.env.ANTHROPIC_API_KEY): BenchLlm {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const client = new Anthropic({ apiKey, maxRetries: 6 });
  return {
    async complete({ model, system, user, maxTokens }) {
      const t0 = Date.now();
      const res = await withNetworkRetry(() =>
        client.messages.create({
          model,
          system,
          max_tokens: maxTokens,
          messages: [{ role: "user", content: user }],
          output_config: { effort: "low" }, // a one-number classification; thinking tokens bill as output
        }),
      );
      return {
        text: res.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        latencyMs: Date.now() - t0,
      };
    },
  };
}

export interface MeteredResponse extends LlmResponse {
  costUsd: number;
  cached: boolean;
}

export interface MeteredLlm {
  complete(req: LlmRequest): Promise<MeteredResponse>;
  /** USD actually spent this process on uncached calls. */
  readonly spent: number;
  readonly calls: { fresh: number; cached: number };
}

/** Wrap a BenchLlm with a disk cache (jsonl, optional) and a budget. */
export function meteredLlm(inner: BenchLlm, opts: { maxCostUsd: number; cachePath?: string; /** false: read the cache but never write to it (dry runs). Default true. */ persist?: boolean }): MeteredLlm {
  const cache = new Map<string, LlmResponse>();
  if (opts.cachePath) {
    if (existsSync(opts.cachePath)) {
      for (const line of readFileSync(opts.cachePath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const { k, ...rest } = JSON.parse(line) as { k: string } & LlmResponse;
          cache.set(k, rest);
        } catch {
          /* torn final line from a killed run */
        }
      }
    } else if (opts.persist !== false) {
      mkdirSync(dirname(opts.cachePath), { recursive: true });
    }
  }
  const state = { spent: 0, calls: { fresh: 0, cached: 0 } };
  return {
    get spent() {
      return state.spent;
    },
    get calls() {
      return state.calls;
    },
    async complete(req) {
      const k = createHash("sha256").update(JSON.stringify([req.model, req.system, req.user])).digest("hex");
      const hit = cache.get(k);
      if (hit) {
        state.calls.cached++;
        return { ...hit, costUsd: costUsd(req.model, hit.inputTokens, hit.outputTokens), cached: true };
      }
      // Pre-flight: ~3.5 chars/token input, plus max output, so one call can't overshoot far.
      const worst = costUsd(req.model, Math.ceil((req.system.length + req.user.length) / 3.5), req.maxTokens);
      if (state.spent + worst > opts.maxCostUsd) throw new BudgetExceededError(state.spent, opts.maxCostUsd);
      const res = await inner.complete(req);
      const cost = costUsd(req.model, res.inputTokens, res.outputTokens);
      state.spent += cost;
      state.calls.fresh++;
      cache.set(k, res);
      if (opts.cachePath && opts.persist !== false) appendFileSync(opts.cachePath, JSON.stringify({ k, ...res }) + "\n");
      return { ...res, costUsd: cost, cached: false };
    },
  };
}
