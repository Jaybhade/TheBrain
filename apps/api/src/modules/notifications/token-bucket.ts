/**
 * Per-user token-bucket backpressure (#117, ADR-0004). This is the load-bearing
 * anti-spam P0 for the notifications epic: it rate-limits how many non-INTERRUPT
 * pushes a user can receive, so a burst of high-salience items can't spam them.
 *
 * Policy (ADR-0004): "refill ~4/hr, capacity 6; INTERRUPT exempt; overflow →
 * digest queue". Capacity 6 lets a short burst through; 4/hr refill (one token
 * every 15 min) is the sustained rate. When the bucket is empty the delivery
 * gate DIVERTS the push to the digest sink instead of pushing it now — the
 * coalescing / morning-slot ping that drains that sink is the NEXT ticket
 * (#118); #117 only fills the bucket + diverts overflow.
 *
 * Continuous refill: rather than a timer, we compute tokens lazily on each
 * `tryConsume` from the elapsed wall-clock since the last refill —
 * `tokens = min(cap, tokens + elapsedMs / refillIntervalMs)`. This is pure with
 * respect to an INJECTED `now`, so the hermetic test (AC2) drives a fixed clock
 * and asserts refill + overflow deterministically without real time.
 *
 * IN-MEMORY / PER-INSTANCE: the bucket state lives in a process-local Map, like
 * the budget counter (`platform/model-router/budget.ts`). That is fine at this
 * scale; ADR-0004 flags Redis as the multi-instance upgrade (same trade-off as
 * the budget counter), to be revisited against real usage data.
 */

/** ADR-0004: capacity 6 — the most pushes a user can get in a tight burst. */
export const BUCKET_CAPACITY = 6;

/** ADR-0004: refill ~4/hr — the sustained rate once the burst is spent. */
export const BUCKET_REFILL_PER_HOUR = 4;

/** Derived: one token every 15 min (3_600_000 / 4). The continuous refill step. */
export const REFILL_INTERVAL_MS = 3_600_000 / BUCKET_REFILL_PER_HOUR;

/** Per-user bucket state: fractional tokens + the instant they were last refilled. */
interface BucketState {
  /** Available tokens, fractional (a partial token accrues between whole ones). */
  tokens: number;
  /** Wall-clock ms of the last refill computation (the continuous-refill anchor). */
  lastRefillMs: number;
}

/** Tuning seam so tests can build a bucket with explicit capacity/refill. */
export interface TokenBucketOptions {
  readonly capacity?: number;
  readonly refillIntervalMs?: number;
}

/**
 * A per-user token bucket. One instance per process; the delivery pipeline owns
 * the singleton ({@link defaultTokenBucket}). A user's bucket is created FULL on
 * first touch (a fresh user gets the whole burst allowance), then refills
 * continuously from elapsed time.
 */
export class TokenBucket {
  private readonly buckets = new Map<string, BucketState>();
  private readonly capacity: number;
  private readonly refillIntervalMs: number;

  constructor(options: TokenBucketOptions = {}) {
    this.capacity = options.capacity ?? BUCKET_CAPACITY;
    this.refillIntervalMs = options.refillIntervalMs ?? REFILL_INTERVAL_MS;
  }

  /**
   * Refill a user's bucket to reflect time elapsed since its last refill, then,
   * if at least one whole token is available, consume one and return `true`.
   * Otherwise the bucket is empty → return `false` (the caller DIVERTS to the
   * digest sink). Pure with respect to the injected `now`, so a fixed clock
   * makes the burst/refill behaviour fully deterministic.
   *
   * INTERRUPT never reaches here — it's exempt and bypasses the bucket in the
   * delivery gate, so no token is ever spent for an INTERRUPT.
   *
   * `override` lets a caller apply the LIVE runtime-config capacity/refill (#254)
   * on the singleton instance per call, without reconstructing it: the cap is
   * clamped down immediately (a lowered cap takes effect at once) and the refill
   * interval is honoured for the accrual since the last touch. When omitted, the
   * instance's constructor values apply (unchanged for existing callers/tests).
   */
  tryConsume(userId: string, now: Date, override?: TokenBucketOptions): boolean {
    const capacity = override?.capacity ?? this.capacity;
    const refillIntervalMs = override?.refillIntervalMs ?? this.refillIntervalMs;
    const nowMs = now.getTime();
    const state = this.buckets.get(userId);

    if (!state) {
      // First touch: a fresh user starts with a FULL bucket, then spends one.
      this.buckets.set(userId, { tokens: capacity - 1, lastRefillMs: nowMs });
      return true;
    }

    // Continuous refill: add the fractional tokens accrued since the last touch,
    // capped at capacity. Clamp elapsed at 0 so a non-monotonic clock can't
    // subtract tokens. A lowered live cap clamps existing tokens down here too.
    const elapsedMs = Math.max(0, nowMs - state.lastRefillMs);
    state.tokens = Math.min(capacity, state.tokens + elapsedMs / refillIntervalMs);
    state.lastRefillMs = nowMs;

    if (state.tokens >= 1) {
      state.tokens -= 1;
      return true;
    }
    return false;
  }

  /**
   * Read a user's current token count (refilled to `now`) WITHOUT consuming —
   * a test/introspection seam. Never mutates whether a token would be spent.
   * `override` applies the live runtime-config cap/refill as in {@link tryConsume}.
   */
  peek(userId: string, now: Date, override?: TokenBucketOptions): number {
    const capacity = override?.capacity ?? this.capacity;
    const refillIntervalMs = override?.refillIntervalMs ?? this.refillIntervalMs;
    const state = this.buckets.get(userId);
    if (!state) return capacity; // untouched user is full
    const elapsedMs = Math.max(0, now.getTime() - state.lastRefillMs);
    return Math.min(capacity, state.tokens + elapsedMs / refillIntervalMs);
  }

  /** Drop all in-memory buckets (test seam: simulate a fresh process). */
  reset(): void {
    this.buckets.clear();
  }
}

/**
 * The process-wide token bucket the delivery pipeline consults (#117). Singleton
 * so the per-user counters are shared across every delivery in this instance.
 */
export const defaultTokenBucket = new TokenBucket();

/**
 * Consume one token for `userId` at `now`, applying the LIVE runtime-config
 * bucket (#254): the operator-tuned `capacity` + `refillPerHour` from the config
 * service override the ADR-0004 defaults, honoured on THIS call without a
 * restart. This is the default the delivery pipeline uses so a lowered cap takes
 * effect within the config cache TTL. `now` is injected (M10). The config read is
 * cached in-process (short TTL), so this stays cheap on the hot path.
 */
export async function consumeTokenWithLiveConfig(userId: string, now: Date): Promise<boolean> {
  const { configService } = await import('../../platform/config/config.service.js');
  const bucket = await configService.get('notifications.tokenBucket', now);
  return defaultTokenBucket.tryConsume(userId, now, {
    capacity: bucket.capacity,
    refillIntervalMs: 3_600_000 / bucket.refillPerHour,
  });
}
