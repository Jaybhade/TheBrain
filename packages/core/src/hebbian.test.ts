import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EDGE_WEIGHT,
  EDGE_DECAY_AFTER_NIGHTS,
  EDGE_DECAY_FACTOR,
  EDGE_PRUNE_FLOOR,
  HEBBIAN_INCREMENT,
  MAX_EDGE_WEIGHT,
  belowFloor,
  decayWeight,
  isDueForDecay,
  strengthenWeight,
} from './hebbian.js';

/**
 * Pure Hebbian edge math (§08.8 J4). Deterministic given inputs; the decay window
 * predicate takes an injected `now` (invariant §2.6) so it never reads the clock.
 * Constants are asserted against themselves (read from code, never restated from
 * docs), so a future constant change stays internally consistent.
 */

const MS_PER_NIGHT = 24 * 60 * 60 * 1000;

describe('strengthenWeight', () => {
  it('adds the Hebbian increment to a co-recalled edge', () => {
    expect(strengthenWeight(DEFAULT_EDGE_WEIGHT)).toBeCloseTo(DEFAULT_EDGE_WEIGHT + HEBBIAN_INCREMENT, 10);
  });

  it('is capped at MAX_EDGE_WEIGHT (repeated co-activation saturates, never overflows)', () => {
    expect(strengthenWeight(MAX_EDGE_WEIGHT)).toBe(MAX_EDGE_WEIGHT);
    expect(strengthenWeight(MAX_EDGE_WEIGHT - HEBBIAN_INCREMENT / 2)).toBe(MAX_EDGE_WEIGHT);
  });

  it('is monotonic — the result is never less than the input', () => {
    for (const w of [0, 0.1, 0.55, 0.95, 1]) expect(strengthenWeight(w)).toBeGreaterThanOrEqual(w);
  });
});

describe('decayWeight', () => {
  it('scales an untouched edge down multiplicatively', () => {
    expect(decayWeight(0.8)).toBeCloseTo(0.8 * EDGE_DECAY_FACTOR, 10);
  });

  it('is strictly shrinking for a positive weight and never goes negative', () => {
    expect(decayWeight(0.5)).toBeLessThan(0.5);
    expect(decayWeight(0)).toBe(0);
  });

  it('repeated decay eventually crosses the prune floor', () => {
    let w = DEFAULT_EDGE_WEIGHT;
    let steps = 0;
    while (!belowFloor(w) && steps < 100) {
      w = decayWeight(w);
      steps += 1;
    }
    expect(belowFloor(w)).toBe(true);
    expect(steps).toBeGreaterThan(0);
  });
});

describe('belowFloor', () => {
  it('is true strictly below the floor and false at/above it', () => {
    expect(belowFloor(EDGE_PRUNE_FLOOR - 0.0001)).toBe(true);
    expect(belowFloor(EDGE_PRUNE_FLOOR)).toBe(false);
    expect(belowFloor(DEFAULT_EDGE_WEIGHT)).toBe(false);
  });

  it('never prunes a brand-new default-weight edge', () => {
    expect(belowFloor(DEFAULT_EDGE_WEIGHT)).toBe(false);
  });
});

describe('isDueForDecay (injected now)', () => {
  const touched = new Date('2026-07-01T03:00:00.000Z');

  it('is false within the decay window', () => {
    const now = new Date(touched.getTime() + (EDGE_DECAY_AFTER_NIGHTS - 1) * MS_PER_NIGHT);
    expect(isDueForDecay(touched, now)).toBe(false);
  });

  it('is true once a full window has elapsed', () => {
    const now = new Date(touched.getTime() + EDGE_DECAY_AFTER_NIGHTS * MS_PER_NIGHT);
    expect(isDueForDecay(touched, now)).toBe(true);
  });

  it('honours an explicit nights argument', () => {
    const now = new Date(touched.getTime() + 3 * MS_PER_NIGHT);
    expect(isDueForDecay(touched, now, 3)).toBe(true);
    expect(isDueForDecay(touched, now, 4)).toBe(false);
  });
});
