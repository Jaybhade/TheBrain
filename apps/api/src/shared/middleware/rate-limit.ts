import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../http/api-error.js';

/**
 * A tiny in-memory fixed-window rate limiter (#63). Per-process (no shared store)
 * — sufficient for the single-instance Phase-1 API; a distributed limiter is a
 * later concern. The window resets `windowMs` after the first hit in a window.
 * The pure {@link FixedWindowRateLimiter} takes `now` so its boundaries are
 * deterministically unit-testable; the middleware feeds it `Date.now()`.
 */
export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Record a hit for `key`; returns whether it's allowed + ms until the window resets. */
  hit(key: string, now: number): { allowed: boolean; retryAfterMs: number } {
    const window = this.windows.get(key);
    if (!window || now >= window.resetAt) {
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfterMs: 0 };
    }
    if (window.count < this.limit) {
      window.count += 1;
      return { allowed: true, retryAfterMs: 0 };
    }
    return { allowed: false, retryAfterMs: window.resetAt - now };
  }

  /** Clear all windows — used by tests to isolate cases. */
  reset(): void {
    this.windows.clear();
  }
}

/**
 * Express middleware gating a route by `limiter`, keyed by `keyFn(req)` (e.g. the
 * user id). On breach it sets `Retry-After` and throws a 429. Use AFTER
 * `requireAuth` when keying by user.
 */
export function rateLimit(limiter: FixedWindowRateLimiter, keyFn: (req: Request) => string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const { allowed, retryAfterMs } = limiter.hit(keyFn(req), Date.now());
    if (!allowed) {
      res.setHeader('Retry-After', Math.ceil(retryAfterMs / 1000));
      throw ApiError.tooManyRequests('Rate limit exceeded — try again shortly');
    }
    next();
  };
}
