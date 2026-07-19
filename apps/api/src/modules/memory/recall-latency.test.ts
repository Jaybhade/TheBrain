import { afterEach, describe, expect, it } from 'vitest';
import {
  RECALL_LATENCY_BUFFER_SIZE,
  getRecallLatencyStats,
  recordRecallLatency,
  __resetRecallLatency,
} from './recall-latency.js';

/**
 * Pure unit tests for the synchronous recall-latency metric (#308). No DB, no
 * HTTP — this is the testable core behind the §13.2 exit-gate criterion 2 claim
 * "HOT recall sub-200ms" (so it is measured, not asserted). The percentile helper
 * itself is covered by `ack-latency.test.ts` (reused, not re-tested here).
 */
describe('recall-latency recorder', () => {
  afterEach(() => {
    __resetRecallLatency();
  });

  it('reports zeroed stats when nothing has been recorded', () => {
    // Criterion: empty recorder → { count: 0, p95: 0, p50: 0, max: 0 } (never NaN).
    expect(getRecallLatencyStats()).toEqual({ count: 0, p95: 0, p50: 0, max: 0 });
  });

  it('reflects recorded samples in the stats (count, max, nearest-rank p95/p50)', () => {
    // Deterministic injected samples 1..100 — no wall clock, so no M10 flake.
    for (let i = 1; i <= 100; i++) recordRecallLatency(i);
    const stats = getRecallLatencyStats();
    expect(stats.count).toBe(100);
    expect(stats.p50).toBe(50);
    expect(stats.p95).toBe(95); // nearest-rank: 95th of 1..100
    expect(stats.max).toBe(100);
  });

  it('caps the ring buffer at the bound (oldest samples evicted)', () => {
    // Record one more than the bound; the very first sample must be evicted.
    const overflow = RECALL_LATENCY_BUFFER_SIZE + 1;
    for (let i = 1; i <= overflow; i++) recordRecallLatency(i);
    const stats = getRecallLatencyStats();
    expect(stats.count).toBe(RECALL_LATENCY_BUFFER_SIZE);
    expect(stats.max).toBe(overflow); // newest sample retained, sample #1 gone
  });

  it('ignores non-finite samples', () => {
    recordRecallLatency(Number.NaN);
    recordRecallLatency(Number.POSITIVE_INFINITY);
    recordRecallLatency(Number.NEGATIVE_INFINITY);
    expect(getRecallLatencyStats().count).toBe(0);
  });

  it('__resetRecallLatency isolates cases (clears the reservoir)', () => {
    recordRecallLatency(42);
    expect(getRecallLatencyStats().count).toBe(1);
    __resetRecallLatency();
    expect(getRecallLatencyStats()).toEqual({ count: 0, p95: 0, p50: 0, max: 0 });
  });
});
