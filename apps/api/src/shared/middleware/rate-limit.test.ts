import { describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter } from './rate-limit.js';

/** Unit tests for the fixed-window rate limiter core (#63) — clock injected. */

describe('FixedWindowRateLimiter', () => {
  it('allows up to `limit` hits per window, then blocks', () => {
    const rl = new FixedWindowRateLimiter(3, 60_000);
    expect(rl.hit('u', 0).allowed).toBe(true);
    expect(rl.hit('u', 10).allowed).toBe(true);
    expect(rl.hit('u', 20).allowed).toBe(true);
    const fourth = rl.hit('u', 30);
    expect(fourth.allowed).toBe(false);
    expect(fourth.retryAfterMs).toBe(60_000 - 30); // until the window resets
  });

  it('resets after the window elapses', () => {
    const rl = new FixedWindowRateLimiter(1, 60_000);
    expect(rl.hit('u', 0).allowed).toBe(true);
    expect(rl.hit('u', 59_999).allowed).toBe(false);
    expect(rl.hit('u', 60_000).allowed).toBe(true); // new window
  });

  it('tracks keys independently', () => {
    const rl = new FixedWindowRateLimiter(1, 60_000);
    expect(rl.hit('a', 0).allowed).toBe(true);
    expect(rl.hit('b', 0).allowed).toBe(true); // different key, own budget
    expect(rl.hit('a', 0).allowed).toBe(false);
  });
});
