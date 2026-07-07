import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  evaluateFlag,
  fnv1a32,
  stableBucket,
  type FlagDefinition,
} from './flags.js';

/**
 * Feature-flag evaluation math (#264). Pure, deterministic, no DB/clock/network —
 * every acceptance criterion about bucketing, stability, allowlist precedence and
 * the kill switch is proven here as a fast unit test.
 */

/** A boolean flag helper with sensible defaults, overridable per test. */
function flag(overrides: Partial<FlagDefinition> = {}): FlagDefinition {
  return {
    key: 'test.flag',
    enabled: true,
    variants: [],
    rolloutPct: 0,
    allowlist: [],
    ...overrides,
  };
}

describe('fnv1a32', () => {
  it('is deterministic and unsigned 32-bit', () => {
    const a = fnv1a32('hello');
    expect(a).toBe(fnv1a32('hello'));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThanOrEqual(0xffffffff);
    expect(Number.isInteger(a)).toBe(true);
  });

  it('differs for different inputs', () => {
    expect(fnv1a32('a')).not.toBe(fnv1a32('b'));
    expect(fnv1a32('user:flagA')).not.toBe(fnv1a32('user:flagB'));
  });
});

describe('stableBucket', () => {
  it('is always in [0, 99]', () => {
    for (let i = 0; i < 500; i++) {
      const b = stableBucket(randomUUID(), 'f');
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(99);
    }
  });

  it('is stable for the same (user, flag)', () => {
    const u = randomUUID();
    expect(stableBucket(u, 'f')).toBe(stableBucket(u, 'f'));
  });

  it('differs the same user across flags (independent cohorts)', () => {
    // Not a guarantee for every user, but over many users the two flags must NOT
    // partition the population identically — the flag key is folded into the hash.
    let sameCount = 0;
    const N = 1000;
    for (let i = 0; i < N; i++) {
      const u = randomUUID();
      if (stableBucket(u, 'flagA') === stableBucket(u, 'flagB')) sameCount++;
    }
    // If the two flags bucketed identically, sameCount would be N. Uniform-ish
    // independent buckets collide ~1/100 of the time; allow generous slack.
    expect(sameCount).toBeLessThan(N / 2);
  });
});

describe('evaluateFlag — kill switch (AC: kill switch overrides everything)', () => {
  it('a disabled flag is OFF even for an allowlisted user', () => {
    const u = randomUUID();
    const f = flag({ enabled: false, rolloutPct: 100, allowlist: [u], variants: ['a', 'b'] });
    expect(evaluateFlag(f, u)).toEqual({ enabled: false, variant: null });
  });

  it('a disabled flag is OFF even at 100% rollout', () => {
    const f = flag({ enabled: false, rolloutPct: 100 });
    for (let i = 0; i < 100; i++) {
      expect(evaluateFlag(f, randomUUID()).enabled).toBe(false);
    }
  });
});

describe('evaluateFlag — allowlist (AC: allowlist overrides percentage)', () => {
  it('an allowlisted user is IN at 0% rollout', () => {
    const u = randomUUID();
    const f = flag({ rolloutPct: 0, allowlist: [u] });
    expect(evaluateFlag(f, u).enabled).toBe(true);
  });

  it('a non-allowlisted user is OUT at 0% rollout', () => {
    const f = flag({ rolloutPct: 0, allowlist: [randomUUID()] });
    expect(evaluateFlag(f, randomUUID()).enabled).toBe(false);
  });
});

describe('evaluateFlag — stability (AC: same user+flag always same variant)', () => {
  it('a variant flag assigns the SAME variant for a user across evaluations', () => {
    const f = flag({ rolloutPct: 100, variants: ['control', 'treatment'] });
    const u = randomUUID();
    const first = evaluateFlag(f, u);
    expect(first.enabled).toBe(true);
    expect(f.variants).toContain(first.variant);
    // Re-evaluate many times (simulating restarts) — never flips.
    for (let i = 0; i < 50; i++) {
      expect(evaluateFlag(f, u)).toEqual(first);
    }
  });

  it('membership is stable across evaluations at a partial rollout', () => {
    const f = flag({ rolloutPct: 50 });
    const u = randomUUID();
    const decision = evaluateFlag(f, u).enabled;
    for (let i = 0; i < 50; i++) {
      expect(evaluateFlag(f, u).enabled).toBe(decision);
    }
  });
});

describe('evaluateFlag — distribution (AC: 50% over 1k users buckets ~500)', () => {
  it('a 50% rollout admits ~500 of 1000 seeded users (±tolerance)', () => {
    const f = flag({ rolloutPct: 50 });
    let inCount = 0;
    const N = 1000;
    for (let i = 0; i < N; i++) {
      if (evaluateFlag(f, randomUUID()).enabled) inCount++;
    }
    // ~500 ± 60 (a comfortable ~12% band; a uniform hash over 1k lands well inside).
    expect(inCount).toBeGreaterThan(440);
    expect(inCount).toBeLessThan(560);
  });

  it('0% admits none and 100% admits all', () => {
    const none = flag({ rolloutPct: 0 });
    const all = flag({ rolloutPct: 100 });
    for (let i = 0; i < 200; i++) {
      const u = randomUUID();
      expect(evaluateFlag(none, u).enabled).toBe(false);
      expect(evaluateFlag(all, u).enabled).toBe(true);
    }
  });

  it('a variant flag splits IN users roughly evenly across variants', () => {
    const f = flag({ rolloutPct: 100, variants: ['a', 'b'] });
    const counts: Record<string, number> = { a: 0, b: 0 };
    const N = 1000;
    for (let i = 0; i < N; i++) {
      const v = evaluateFlag(f, randomUUID()).variant;
      if (v) counts[v] = (counts[v] ?? 0) + 1;
    }
    // Roughly 500/500 — allow a generous band.
    expect(counts.a).toBeGreaterThan(400);
    expect(counts.b).toBeGreaterThan(400);
    expect(counts.a! + counts.b!).toBe(N);
  });
});

describe('evaluateFlag — variants (OUT users get the control)', () => {
  it('an OUT user of a variant flag gets variant null', () => {
    const f = flag({ rolloutPct: 0, variants: ['a', 'b'] });
    expect(evaluateFlag(f, randomUUID())).toEqual({ enabled: false, variant: null });
  });

  it('a boolean flag never reports a variant', () => {
    const f = flag({ rolloutPct: 100, variants: [] });
    expect(evaluateFlag(f, randomUUID())).toEqual({ enabled: true, variant: null });
  });
});
