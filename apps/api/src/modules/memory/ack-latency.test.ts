import { afterEach, describe, expect, it } from 'vitest';
import {
  ACK_LATENCY_BUFFER_SIZE,
  getAckLatencyStats,
  percentile,
  recordAckLatency,
  __resetAckLatency,
} from './ack-latency.js';

/**
 * Pure unit tests for the capture ACK-latency metric (#73). No DB, no HTTP —
 * this is the testable core behind the Phase 0 exit-gate claim
 * "ACK latency p95 < 400ms" (so it is measured, not asserted).
 */
describe('percentile', () => {
  // `p` is a fraction in [0, 1]. Operates on a copy (sorts internally).
  it('returns 0 for an empty sample set', () => {
    // Criterion: no data → a defined, non-NaN floor (0), never a crash.
    expect(percentile([], 0.95)).toBe(0);
  });

  it('returns the only value for a single sample', () => {
    expect(percentile([42], 0.95)).toBe(42);
    expect(percentile([42], 0.5)).toBe(42);
  });

  it('computes a known p95 over a fixed array', () => {
    // 1..100 → nearest-rank p95 is the 95th value = 95.
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(samples, 0.95)).toBe(95);
    expect(percentile(samples, 0.5)).toBe(50);
  });

  it('is order-independent (sorts internally)', () => {
    expect(percentile([95, 1, 50, 12, 3], 0.5)).toBe(percentile([1, 3, 12, 50, 95], 0.5));
  });

  it('clamps p to the [0, 1] range', () => {
    const samples = [10, 20, 30, 40, 50];
    expect(percentile(samples, 0)).toBe(10); // floor → min
    expect(percentile(samples, -5)).toBe(10); // clamped to 0
    expect(percentile(samples, 1)).toBe(50); // ceil → max
    expect(percentile(samples, 5)).toBe(50); // clamped to 1
  });
});

describe('ACK-latency recorder', () => {
  afterEach(() => {
    __resetAckLatency();
  });

  it('reports zeroed stats when nothing has been recorded', () => {
    // Criterion: empty recorder → { count: 0, p95: 0, p50: 0, max: 0 }.
    expect(getAckLatencyStats()).toEqual({ count: 0, p95: 0, p50: 0, max: 0 });
  });

  it('reflects recorded samples in the stats', () => {
    for (let i = 1; i <= 100; i++) recordAckLatency(i);
    const stats = getAckLatencyStats();
    expect(stats.count).toBe(100);
    expect(stats.p50).toBe(50);
    expect(stats.p95).toBe(95);
    expect(stats.max).toBe(100);
  });

  it('caps the ring buffer at the bound (oldest samples evicted)', () => {
    // Record one more than the bound; the very first sample must be gone.
    const overflow = ACK_LATENCY_BUFFER_SIZE + 1;
    for (let i = 1; i <= overflow; i++) recordAckLatency(i);
    const stats = getAckLatencyStats();
    expect(stats.count).toBe(ACK_LATENCY_BUFFER_SIZE);
    expect(stats.max).toBe(overflow); // newest sample retained
  });

  it('ignores non-finite samples', () => {
    recordAckLatency(Number.NaN);
    recordAckLatency(Number.POSITIVE_INFINITY);
    expect(getAckLatencyStats().count).toBe(0);
  });
});
