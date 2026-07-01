import { describe, expect, it } from 'vitest';
import {
  BUCKET_CAPACITY,
  BUCKET_REFILL_PER_HOUR,
  REFILL_INTERVAL_MS,
  TokenBucket,
} from '../src/modules/notifications/token-bucket.js';

/**
 * Hermetic unit tests for the per-user token bucket (#117, ADR-0004) — the
 * anti-spam P0. Everything is driven by a FIXED, INJECTED clock (`now`), so
 * refill + overflow are deterministic without any real time (AC2). No DB, no
 * pg-boss, no network.
 */

const BASE = new Date('2026-07-01T00:00:00Z');
/** Advance `BASE` by `minutes` — the fixed-clock knob the tests turn. */
function at(minutes: number): Date {
  return new Date(BASE.getTime() + minutes * 60_000);
}

describe('TokenBucket (#117)', () => {
  describe('constants match ADR-0004', () => {
    it('capacity 6, refill 4/hr ⇒ one token every 15 min', () => {
      expect(BUCKET_CAPACITY).toBe(6);
      expect(BUCKET_REFILL_PER_HOUR).toBe(4);
      expect(REFILL_INTERVAL_MS).toBe(15 * 60_000);
    });
  });

  describe('capacity cap — a burst beyond capacity is refused', () => {
    it('allows exactly 6 rapid consumes, then the 7th has no token', () => {
      const bucket = new TokenBucket();
      // Same instant for all — no refill accrues between them (a tight burst).
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) {
        expect(bucket.tryConsume('u1', BASE)).toBe(true);
      }
      // 7th rapid push: bucket empty → refused (the caller diverts to digest).
      expect(bucket.tryConsume('u1', BASE)).toBe(false);
    });
  });

  describe('continuous refill over time (fixed clock)', () => {
    it('refills one token per 15 min after the burst is spent', () => {
      const bucket = new TokenBucket();
      // Drain the full bucket at t=0.
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) bucket.tryConsume('u1', BASE);
      expect(bucket.tryConsume('u1', at(0))).toBe(false); // empty

      // +15 min → exactly one token back → one consume succeeds, the next fails.
      expect(bucket.tryConsume('u1', at(15))).toBe(true);
      expect(bucket.tryConsume('u1', at(15))).toBe(false);
    });

    it('accrues 1 / 2 / 4 tokens at 15 / 30 / 60 min, capped at capacity', () => {
      // peek() reads the refilled count without consuming.
      const b15 = new TokenBucket();
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) b15.tryConsume('u1', BASE);
      expect(b15.peek('u1', at(15))).toBeCloseTo(1, 5);

      const b30 = new TokenBucket();
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) b30.tryConsume('u1', BASE);
      expect(b30.peek('u1', at(30))).toBeCloseTo(2, 5);

      const b60 = new TokenBucket();
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) b60.tryConsume('u1', BASE);
      expect(b60.peek('u1', at(60))).toBeCloseTo(4, 5);
    });

    it('never refills past capacity even after a long idle', () => {
      const bucket = new TokenBucket();
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) bucket.tryConsume('u1', BASE);
      // 24h later would accrue 96 tokens un-capped, but capacity is 6.
      expect(bucket.peek('u1', at(24 * 60))).toBe(BUCKET_CAPACITY);
      // And only 6 consumes succeed off that cap.
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) {
        expect(bucket.tryConsume('u1', at(24 * 60))).toBe(true);
      }
      expect(bucket.tryConsume('u1', at(24 * 60))).toBe(false);
    });
  });

  describe('per-user isolation', () => {
    it('one user draining their bucket does not affect another', () => {
      const bucket = new TokenBucket();
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) bucket.tryConsume('u1', BASE);
      expect(bucket.tryConsume('u1', BASE)).toBe(false); // u1 drained
      // u2 is untouched → full → its first consume succeeds.
      expect(bucket.tryConsume('u2', BASE)).toBe(true);
    });
  });

  describe('clock safety', () => {
    it('a backwards clock never subtracts tokens', () => {
      const bucket = new TokenBucket();
      bucket.tryConsume('u1', at(60)); // anchor lastRefill at t=60
      // A now BEFORE lastRefill: elapsed clamps to 0, no negative refill.
      expect(bucket.peek('u1', at(0))).toBeCloseTo(BUCKET_CAPACITY - 1, 5);
    });
  });

  describe('reset seam', () => {
    it('reset() drops state so a user is full again', () => {
      const bucket = new TokenBucket();
      for (let i = 0; i < BUCKET_CAPACITY; i += 1) bucket.tryConsume('u1', BASE);
      expect(bucket.tryConsume('u1', BASE)).toBe(false);
      bucket.reset();
      expect(bucket.tryConsume('u1', BASE)).toBe(true);
    });
  });
});
