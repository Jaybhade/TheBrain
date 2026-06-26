import { describe, expect, it } from 'vitest';
import { TIER_THRESHOLDS } from '@thebrain/types';
import {
  DEFAULT_HALF_LIFE_MS,
  computeHeat,
  recencyDecay,
  retrievalScore,
  tierForHeat,
} from './heat.js';

describe('recencyDecay', () => {
  it('is 1.0 at Δt=0', () => {
    expect(recencyDecay(0)).toBe(1);
  });

  it('treats negative Δt as no decay', () => {
    expect(recencyDecay(-1000)).toBe(1);
  });

  it('is ~0.5 at one half-life', () => {
    expect(recencyDecay(DEFAULT_HALF_LIFE_MS)).toBeCloseTo(0.5, 10);
  });

  it('is ~0.25 at two half-lives', () => {
    expect(recencyDecay(2 * DEFAULT_HALF_LIFE_MS)).toBeCloseTo(0.25, 10);
  });

  it('honours a custom half-life', () => {
    const halfLife = 1000;
    expect(recencyDecay(1000, halfLife)).toBeCloseTo(0.5, 10);
  });

  it('decreases monotonically with age', () => {
    const a = recencyDecay(1 * DEFAULT_HALF_LIFE_MS);
    const b = recencyDecay(2 * DEFAULT_HALF_LIFE_MS);
    const c = recencyDecay(3 * DEFAULT_HALF_LIFE_MS);
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
  });
});

describe('computeHeat', () => {
  const base = { lastAccessedMsAgo: 0, frequency: 1, salience: 0.6 };

  it('stays within [0, 1]', () => {
    const samples = [
      { lastAccessedMsAgo: 0, frequency: 0, salience: 0 },
      { lastAccessedMsAgo: 0, frequency: 1_000_000, salience: 1 },
      { lastAccessedMsAgo: DEFAULT_HALF_LIFE_MS, frequency: 50, salience: 0.5 },
      { lastAccessedMsAgo: 100 * DEFAULT_HALF_LIFE_MS, frequency: 5, salience: 1 },
    ];
    for (const s of samples) {
      const h = computeHeat(s);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(1);
    }
  });

  it('is non-decreasing in salience', () => {
    const low = computeHeat({ ...base, salience: 0.2 });
    const mid = computeHeat({ ...base, salience: 0.5 });
    const high = computeHeat({ ...base, salience: 0.9 });
    expect(mid).toBeGreaterThanOrEqual(low);
    expect(high).toBeGreaterThanOrEqual(mid);
  });

  it('is non-decreasing in frequency', () => {
    const f1 = computeHeat({ ...base, frequency: 1 });
    const f10 = computeHeat({ ...base, frequency: 10 });
    const f100 = computeHeat({ ...base, frequency: 100 });
    expect(f10).toBeGreaterThanOrEqual(f1);
    expect(f100).toBeGreaterThanOrEqual(f10);
  });

  it('decays with age (older memories are cooler)', () => {
    const fresh = computeHeat({ ...base, lastAccessedMsAgo: 0 });
    const aged = computeHeat({ ...base, lastAccessedMsAgo: DEFAULT_HALF_LIFE_MS });
    const ancient = computeHeat({ ...base, lastAccessedMsAgo: 10 * DEFAULT_HALF_LIFE_MS });
    expect(fresh).toBeGreaterThan(aged);
    expect(aged).toBeGreaterThan(ancient);
  });

  it('is 0 when salience is 0', () => {
    expect(computeHeat({ ...base, salience: 0 })).toBe(0);
  });
});

describe('tierForHeat', () => {
  it('maps each threshold lower-bound to its tier', () => {
    expect(tierForHeat(TIER_THRESHOLDS.hot)).toBe('hot');
    expect(tierForHeat(TIER_THRESHOLDS.warm)).toBe('warm');
    expect(tierForHeat(TIER_THRESHOLDS.cool)).toBe('cool');
    expect(tierForHeat(TIER_THRESHOLDS.cold)).toBe('cold');
    expect(tierForHeat(TIER_THRESHOLDS.frozen)).toBe('frozen');
  });

  it('maps values just below a boundary to the cooler tier', () => {
    expect(tierForHeat(TIER_THRESHOLDS.hot - 0.001)).toBe('warm');
    expect(tierForHeat(TIER_THRESHOLDS.warm - 0.001)).toBe('cool');
    expect(tierForHeat(TIER_THRESHOLDS.cool - 0.001)).toBe('cold');
    expect(tierForHeat(TIER_THRESHOLDS.cold - 0.001)).toBe('frozen');
  });

  it('maps the extremes', () => {
    expect(tierForHeat(1)).toBe('hot');
    expect(tierForHeat(0)).toBe('frozen');
  });
});

describe('retrievalScore', () => {
  it('returns 1 when every component is 1 with default weights (weights sum to 1)', () => {
    const score = retrievalScore({ vectorSim: 1, bm25: 1, graphProx: 1, heat: 1 });
    expect(score).toBeCloseTo(1, 10);
  });

  it('returns 0 when every component is 0', () => {
    expect(retrievalScore({ vectorSim: 0, bm25: 0, graphProx: 0, heat: 0 })).toBe(0);
  });
});
