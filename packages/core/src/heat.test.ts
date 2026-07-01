import { describe, expect, it } from 'vitest';
import { type HeatSignals, HALF_LIFE, TIER_THRESHOLDS } from '@thebrain/types';
import {
  DEFAULT_USER_FREQ_NORM,
  TIER_DEAD_BAND,
  bucketWithHysteresis,
  computeHeat,
  retrievalScore,
  tierForHeat,
} from './heat.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('computeHeat', () => {
  const base: HeatSignals = {
    type: 'episodic',
    lastAccessedMsAgo: 0,
    accessCount: 1,
    salience: 0.6,
  };

  // The §06.1 WORKED EXAMPLE (ADR-0003): an episodic memory (half-life 14d) with
  // salience 0.5 has an effective half-life of 14 × 1.5 = 21d. Touched once
  // (access_count 1 → log(2)/user_freq_norm ≈ 0.4) and read 7 days ago:
  //   rec  = exp(−ln2/21 × 7) ≈ 0.79
  //   heat = 0.79 × 0.4 × 0.5 ≈ 0.16 → cool
  it('reproduces the §06.1 worked example (episodic, sal 0.5, 7d ago → ~0.16, cool)', () => {
    const heat = computeHeat({
      type: 'episodic',
      lastAccessedMsAgo: 7 * DAY_MS,
      accessCount: 1,
      salience: 0.5,
    });
    expect(heat).toBeCloseTo(0.16, 2);
    expect(tierForHeat(heat)).toBe('cool');
  });

  it('uses freq ≈ 0.4 at access_count = 1 (the worked-example normaliser)', () => {
    // freq = log(1 + 1) / user_freq_norm
    expect(Math.log1p(1) / DEFAULT_USER_FREQ_NORM).toBeCloseTo(0.4, 10);
  });

  it('decays by exactly the half-life: rec = 0.5 at one effective half-life', () => {
    // salience 0 zeroes heat, so probe the recency factor via the ratio of two
    // ages a half-life apart at fixed salience/accessCount.
    const sal = 0.5;
    const hlDays = HALF_LIFE.episodic * (1 + sal); // 21d
    const atZero = computeHeat({ type: 'episodic', lastAccessedMsAgo: 0, accessCount: 1, salience: sal });
    const atHalf = computeHeat({
      type: 'episodic',
      lastAccessedMsAgo: hlDays * DAY_MS,
      accessCount: 1,
      salience: sal,
    });
    expect(atHalf / atZero).toBeCloseTo(0.5, 10);
  });

  it('stays within [0, 1]', () => {
    const samples: HeatSignals[] = [
      { type: 'episodic', lastAccessedMsAgo: 0, accessCount: 0, salience: 0 },
      { type: 'semantic', lastAccessedMsAgo: 0, accessCount: 1_000_000, salience: 1 },
      { type: 'prospective', lastAccessedMsAgo: 14 * DAY_MS, accessCount: 50, salience: 0.5 },
      { type: 'procedural', lastAccessedMsAgo: 100 * 365 * DAY_MS, accessCount: 5, salience: 1 },
    ];
    for (const s of samples) {
      const h = computeHeat(s);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(1);
    }
  });

  it('is non-decreasing in salience for fresh memories', () => {
    // For Δt=0 the recency factor is 1, so heat = freq · salience — monotone in salience.
    const low = computeHeat({ ...base, salience: 0.2 });
    const mid = computeHeat({ ...base, salience: 0.5 });
    const high = computeHeat({ ...base, salience: 0.9 });
    expect(mid).toBeGreaterThanOrEqual(low);
    expect(high).toBeGreaterThanOrEqual(mid);
  });

  it('is non-decreasing in access_count', () => {
    const f1 = computeHeat({ ...base, accessCount: 1 });
    const f10 = computeHeat({ ...base, accessCount: 10 });
    const f100 = computeHeat({ ...base, accessCount: 100 });
    expect(f10).toBeGreaterThanOrEqual(f1);
    expect(f100).toBeGreaterThanOrEqual(f10);
  });

  it('decays with age (older memories are cooler)', () => {
    const fresh = computeHeat({ ...base, lastAccessedMsAgo: 0 });
    const aged = computeHeat({ ...base, lastAccessedMsAgo: 14 * DAY_MS });
    const ancient = computeHeat({ ...base, lastAccessedMsAgo: 140 * DAY_MS });
    expect(fresh).toBeGreaterThan(aged);
    expect(aged).toBeGreaterThan(ancient);
  });

  it('is 0 when salience is 0', () => {
    expect(computeHeat({ ...base, salience: 0 })).toBe(0);
  });

  it('is 0 when access_count is 0 (never accessed ⇒ freq term is 0)', () => {
    expect(computeHeat({ ...base, accessCount: 0 })).toBe(0);
  });
});

describe('computeHeat — TTL-accelerated decay (forgetting GC, §06.7, #134)', () => {
  // Fixed inputs: some age so the recency factor is < 1 and thus sensitive to λ.
  const overdueBase: HeatSignals = {
    type: 'episodic',
    lastAccessedMsAgo: 14 * DAY_MS,
    accessCount: 3,
    salience: 0.6,
  };

  it('overdueDays = 0 is IDENTICAL to omitting it (backward-compat: λ_eff = λ)', () => {
    // The default field value must reproduce the pre-#134 result exactly.
    expect(computeHeat({ ...overdueBase, overdueDays: 0 })).toBe(computeHeat(overdueBase));
  });

  it('overdueDays > 0 yields STRICTLY LESS heat than overdueDays = 0 (accelerated decay, AC1)', () => {
    const onTime = computeHeat({ ...overdueBase, overdueDays: 0 });
    const overdue = computeHeat({ ...overdueBase, overdueDays: 5 });
    expect(overdue).toBeLessThan(onTime);
  });

  it('is monotonically non-increasing in overdueDays (more overdue ⇒ cooler)', () => {
    const d0 = computeHeat({ ...overdueBase, overdueDays: 0 });
    const d1 = computeHeat({ ...overdueBase, overdueDays: 1 });
    const d10 = computeHeat({ ...overdueBase, overdueDays: 10 });
    const d100 = computeHeat({ ...overdueBase, overdueDays: 100 });
    expect(d1).toBeLessThan(d0);
    expect(d10).toBeLessThan(d1);
    expect(d100).toBeLessThan(d10);
  });

  it('applies λ_eff = λ · (1 + overdueDays): rec at overdueDays=1 equals doubling Δt', () => {
    // At overdueDays = 1, λ_eff = 2λ, so rec(Δt) = exp(−2λ·Δt) = rec(2·Δt) at λ.
    // salience/freq are identical, so the heat ratio matches the recency ratio.
    const overdue1 = computeHeat({ ...overdueBase, overdueDays: 1 });
    const doubleAge = computeHeat({
      ...overdueBase,
      lastAccessedMsAgo: 28 * DAY_MS,
      overdueDays: 0,
    });
    expect(overdue1).toBeCloseTo(doubleAge, 10);
  });

  it('a far-overdue object drives heat toward 0 but stays clamped ≥ 0', () => {
    const h = computeHeat({ ...overdueBase, overdueDays: 100_000 });
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(1e-6);
  });
});

describe('per-type half-life', () => {
  // Identical signals; the only difference is the type → its half-life.
  const signals = { lastAccessedMsAgo: 60 * DAY_MS, accessCount: 5, salience: 0.5 } as const;

  it('semantic (365d) decays slower than episodic (14d) for identical signals', () => {
    const semantic = computeHeat({ ...signals, type: 'semantic' });
    const episodic = computeHeat({ ...signals, type: 'episodic' });
    expect(semantic).toBeGreaterThan(episodic);
  });

  it('orders all five types by their half-life (longer hl ⇒ hotter)', () => {
    // After a fixed age, hotter ↔ longer half-life: prospective < episodic <
    // emotional < procedural < semantic (3 < 14 < 30 < 180 < 365 days).
    const age = { lastAccessedMsAgo: 30 * DAY_MS, accessCount: 5, salience: 0.5 } as const;
    const prospective = computeHeat({ ...age, type: 'prospective' });
    const episodic = computeHeat({ ...age, type: 'episodic' });
    const emotional = computeHeat({ ...age, type: 'emotional' });
    const procedural = computeHeat({ ...age, type: 'procedural' });
    const semantic = computeHeat({ ...age, type: 'semantic' });
    expect(prospective).toBeLessThan(episodic);
    expect(episodic).toBeLessThan(emotional);
    expect(emotional).toBeLessThan(procedural);
    expect(procedural).toBeLessThan(semantic);
  });

  it('higher salience cools slower (longer effective half-life) for the same type', () => {
    // At a fixed age, compare the recency factor at two saliences by dividing
    // out the f₃ salience term: heat / salience = rec · freq, monotone in hl.
    const age = 60 * DAY_MS;
    const lowSal = 0.2;
    const highSal = 0.8;
    const low = computeHeat({ type: 'episodic', lastAccessedMsAgo: age, accessCount: 5, salience: lowSal });
    const high = computeHeat({ type: 'episodic', lastAccessedMsAgo: age, accessCount: 5, salience: highSal });
    // rec(low) = (heat/freq)/salience; freq is identical, so compare heat/salience.
    expect(high / highSal).toBeGreaterThan(low / lowSal);
  });
});

describe('tierForHeat', () => {
  it('buckets each §06.2 band lower-bound to its tier', () => {
    expect(tierForHeat(TIER_THRESHOLDS.hot)).toBe('hot'); // 0.60
    expect(tierForHeat(TIER_THRESHOLDS.warm)).toBe('warm'); // 0.30
    expect(tierForHeat(TIER_THRESHOLDS.cool)).toBe('cool'); // 0.12
    expect(tierForHeat(TIER_THRESHOLDS.cold)).toBe('cold'); // 0.04
    expect(tierForHeat(TIER_THRESHOLDS.frozen)).toBe('frozen'); // 0
  });

  it('buckets representative values inside each §06.2 band', () => {
    expect(tierForHeat(0.9)).toBe('hot');
    expect(tierForHeat(0.45)).toBe('warm');
    expect(tierForHeat(0.2)).toBe('cool');
    expect(tierForHeat(0.08)).toBe('cold');
    expect(tierForHeat(0.01)).toBe('frozen');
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

describe('bucketWithHysteresis — anti-thrash dead-band (§06.5, AC1)', () => {
  const half = TIER_DEAD_BAND / 2; // 0.01

  it('a 0.02 dead-band split: promote at T+0.01, demote at T−0.01', () => {
    expect(TIER_DEAD_BAND).toBe(0.02);
    expect(half).toBeCloseTo(0.01, 10);
  });

  it('heat jittering within ±0.01 of the WARM/HOT boundary does NOT migrate', () => {
    const T = TIER_THRESHOLDS.hot; // 0.60
    // Sitting just below and just above the raw boundary — inside the band.
    // From WARM: not hot enough to promote (needs ≥ T+0.01), stays WARM.
    expect(bucketWithHysteresis(T - half + 0.001, 'warm')).toBe('warm');
    expect(bucketWithHysteresis(T + half - 0.001, 'warm')).toBe('warm');
    // From HOT: not cold enough to demote (needs < T−0.01), stays HOT.
    expect(bucketWithHysteresis(T + half - 0.001, 'hot')).toBe('hot');
    expect(bucketWithHysteresis(T - half + 0.001, 'hot')).toBe('hot');
  });

  it('heat jittering within ±0.01 of the COOL/WARM boundary does NOT migrate', () => {
    const T = TIER_THRESHOLDS.warm; // 0.30
    expect(bucketWithHysteresis(T - half + 0.001, 'cool')).toBe('cool');
    expect(bucketWithHysteresis(T + half - 0.001, 'cool')).toBe('cool');
    expect(bucketWithHysteresis(T + half - 0.001, 'warm')).toBe('warm');
    expect(bucketWithHysteresis(T - half + 0.001, 'warm')).toBe('warm');
  });

  it('a clear cross above T+0.01 promotes', () => {
    // Well past the HOT promote threshold from WARM.
    expect(bucketWithHysteresis(TIER_THRESHOLDS.hot + 0.05, 'warm')).toBe('hot');
    // Well past the WARM promote threshold from COOL.
    expect(bucketWithHysteresis(TIER_THRESHOLDS.warm + 0.05, 'cool')).toBe('warm');
  });

  it('a clear drop below T−0.01 demotes', () => {
    // Well below the HOT demote threshold from HOT.
    expect(bucketWithHysteresis(TIER_THRESHOLDS.hot - 0.05, 'hot')).toBe('warm');
    // Well below the WARM demote threshold from WARM.
    expect(bucketWithHysteresis(TIER_THRESHOLDS.warm - 0.05, 'warm')).toBe('cool');
  });

  it('exactly at the promote threshold (T+0.01) promotes; a hair under stays', () => {
    const T = TIER_THRESHOLDS.hot;
    expect(bucketWithHysteresis(T + half, 'warm')).toBe('hot'); // >= promote
    expect(bucketWithHysteresis(T + half - 1e-9, 'warm')).toBe('warm'); // just under
  });

  it('exactly at the demote threshold (T−0.01) stays; a hair under demotes', () => {
    const T = TIER_THRESHOLDS.hot;
    expect(bucketWithHysteresis(T - half, 'hot')).toBe('hot'); // not < demote
    expect(bucketWithHysteresis(T - half - 1e-9, 'hot')).toBe('warm'); // just under
  });

  it('when the raw bucket already equals current tier, stays put', () => {
    expect(bucketWithHysteresis(0.9, 'hot')).toBe('hot');
    expect(bucketWithHysteresis(0.45, 'warm')).toBe('warm');
    expect(bucketWithHysteresis(0.2, 'cool')).toBe('cool');
  });

  it('a two-tier plunge past both demote thresholds demotes to the raw bucket', () => {
    // A HOT object whose heat cratered into COOL demotes straight to COOL (the raw
    // bucket) — the band only pins near a single boundary, not across a chasm.
    expect(bucketWithHysteresis(0.15, 'hot')).toBe('cool');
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
