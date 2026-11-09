/** USD per million tokens (first-party API list prices; Haiku 5.5 rate is for prompts ≤100K tokens). */
export const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" } as const;

const PRICES: Record<string, { in: number; out: number }> = {
  [MODELS.haiku]: { in: 0.1, out: 0.5 },
  [MODELS.sonnet]: { in: 2, out: 10 },
};

export interface Usage {
  inputTokens: number; // uncached input
  outputTokens: number;
  cacheReadTokens?: number; // billed at 0.1× input
  cacheWriteTokens?: number; // billed at 1.25× input (5-minute cache)
}

export function costUsd(model: string, u: Usage): number {
  const p = PRICES[model];
  if (!p) return 0;
  const input = u.inputTokens + 0.1 * (u.cacheReadTokens ?? 0) + 1.25 * (u.cacheWriteTokens ?? 0);
  return (input * p.in + u.outputTokens * p.out) / 1_000_000;
}
