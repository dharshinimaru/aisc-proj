/** USD per million tokens (first-party API list prices; Haiku 5.5 rate is for prompts ≤100K tokens). */
export const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" } as const;

const PRICES: Record<string, { in: number; out: number }> = {
  [MODELS.haiku]: { in: 0.1, out: 0.5 },
  [MODELS.sonnet]: { in: 2, out: 10 },
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const p = PRICES[model];
  if (!p) return 0;
  return (inputTokens * p.in + outputTokens * p.out) / 1_000_000;
}
