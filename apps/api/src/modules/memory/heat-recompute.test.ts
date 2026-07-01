import { describe, expect, it } from 'vitest';
import { tierForHeat } from '@thebrain/core';
import {
  floorTier,
  isStaleCandidate,
  recomputeInterval,
} from './heat-recompute-queue.js';

/**
 * Pure-helper unit tests for the scheduled heat recompute job (#132, ADR-0003
 * §06.4). These need no DB — they probe the tier-floor, the per-tier cadence, and
 * the staleness predicate in isolation. The decay + re-tier + idempotency ACs are
 * covered by the DB-gated hermetic suite (heat-recompute.integration.test.ts).
 */

const H = 60 * 60 * 1000;
const D = 24 * H;

describe('recomputeInterval — per-tier staleness cadence (§06.4)', () => {
  it('hot is recomputed far more often than cold (hot < warm < cool < cold)', () => {
    expect(recomputeInterval('hot')).toBeLessThan(recomputeInterval('warm'));
    expect(recomputeInterval('warm')).toBeLessThan(recomputeInterval('cool'));
    expect(recomputeInterval('cool')).toBeLessThan(recomputeInterval('cold'));
  });

  it('frozen shares COLD cadence (read-only floor this phase)', () => {
    expect(recomputeInterval('frozen')).toBe(recomputeInterval('cold'));
  });

  it('maps the env defaults to real durations', () => {
    // Defaults: hot 6h, warm 24h, cool 7d, cold 30d.
    expect(recomputeInterval('hot')).toBe(6 * H);
    expect(recomputeInterval('warm')).toBe(24 * H);
    expect(recomputeInterval('cool')).toBe(7 * D);
    expect(recomputeInterval('cold')).toBe(30 * D);
  });
});

describe('floorTier — below-COOL stays physically in COOL (Phase 1, §06.4)', () => {
  it('floors a COLD-band heat up to cool (no physical freeze)', () => {
    // 0.05 buckets to 'cold' by the bands…
    expect(tierForHeat(0.05)).toBe('cold');
    // …but the job floors it to 'cool' (no freeze/eviction this phase).
    expect(floorTier(0.05)).toBe('cool');
  });

  it('floors a FROZEN-band heat up to cool', () => {
    expect(tierForHeat(0.01)).toBe('frozen');
    expect(floorTier(0.01)).toBe('cool');
  });

  it('leaves at-or-above-COOL tiers untouched', () => {
    expect(floorTier(0.9)).toBe('hot');
    expect(floorTier(0.45)).toBe('warm');
    expect(floorTier(0.2)).toBe('cool');
  });
});

describe('isStaleCandidate — the candidate predicate (AC2)', () => {
  const now = new Date('2026-07-01T12:00:00.000Z');

  it('a never-computed row (heat_at null) is always stale', () => {
    expect(
      isStaleCandidate({ tier: 'hot', heatAt: null, lastAccessedAt: null }, now),
    ).toBe(true);
  });

  it('a row whose tier interval has NOT elapsed is fresh', () => {
    // hot interval is 6h; 1h ago is within budget.
    const heatAt = new Date(now.getTime() - 1 * H);
    expect(
      isStaleCandidate({ tier: 'hot', heatAt, lastAccessedAt: heatAt }, now),
    ).toBe(false);
  });

  it('a row whose tier interval HAS elapsed is stale', () => {
    // hot interval is 6h; 7h ago is past budget.
    const heatAt = new Date(now.getTime() - 7 * H);
    expect(
      isStaleCandidate({ tier: 'hot', heatAt, lastAccessedAt: heatAt }, now),
    ).toBe(true);
  });

  it('a fresh row TOUCHED since last calc is stale (last_access > heat_at)', () => {
    const heatAt = new Date(now.getTime() - 1 * H); // within hot budget
    const lastAccessedAt = new Date(now.getTime() - 10 * 60 * 1000); // touched more recently
    expect(isStaleCandidate({ tier: 'hot', heatAt, lastAccessedAt }, now)).toBe(true);
  });

  it('a just-recomputed row (heat_at === now) is NOT reselected (idempotency seam)', () => {
    expect(
      isStaleCandidate({ tier: 'cool', heatAt: now, lastAccessedAt: now }, now),
    ).toBe(false);
  });
});
