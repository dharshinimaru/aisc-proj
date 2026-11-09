/** Per-key rate limiting behind an interface so a shared store (Redis, Upstash) can replace the in-memory bucket. */
export interface RateLimiter {
  take(key: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
}

export class TokenBucketLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; ts: number }>();

  constructor(
    private readonly capacity = 60,
    private readonly refillPerSec = 1,
    private readonly now: () => number = Date.now,
  ) {}

  async take(key: string) {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, ts: t };
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.ts) / 1000) * this.refillPerSec);
    b.ts = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.buckets.set(key, b);
      return { ok: true } as const;
    }
    this.buckets.set(key, b);
    return { ok: false, retryAfterMs: Math.ceil(((1 - b.tokens) / this.refillPerSec) * 1000) } as const;
  }
}
