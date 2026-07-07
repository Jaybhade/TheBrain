import { afterEach, describe, expect, it } from 'vitest';
import { withTimeout } from './admin.service.js';
import {
  buildExitGateStats,
  consecutiveNightStreak,
  dismissalRate,
  EXIT_GATE_TARGETS,
  pctWarmOrCooler,
} from './exit-gate.js';
import {
  getModelCostStats,
  recordModelCost,
  __resetModelCost,
} from '../../platform/model-router/cost.js';

/**
 * Pure unit tests for the `withTimeout` health-probe helper (#57). No DB is
 * touched — this is exactly why the timeout logic was extracted as a pure,
 * exported function: each acceptance criterion is verifiable in isolation.
 */
describe('withTimeout', () => {
  it('reports ok when the probe resolves within the timeout', async () => {
    // Criterion: a healthy probe → { status: 'ok' }.
    const result = await withTimeout(async () => 'pong', 1000, 'postgres');
    expect(result).toEqual({ status: 'ok' });
  });

  it('reports the thrown message when the probe rejects', async () => {
    // Criterion: a failing service → error: <message>.
    const result = await withTimeout(
      async () => {
        throw new Error('connection refused');
      },
      1000,
      'queue',
    );
    expect(result.status).toContain('error');
    expect(result.status).toContain('connection refused');
  });

  it('reports error: timeout when the probe exceeds the timeout', async () => {
    // Criterion: a hung service → error: timeout (never hangs the request).
    // The probe never resolves; a tiny ms keeps the test fast.
    const result = await withTimeout(() => new Promise<never>(() => {}), 10, 'postgres');
    expect(result).toEqual({ status: 'error: timeout' });
  });
});

/**
 * The `/admin/stats` payload surfaces a `modelCost` aggregate (#107, ADR-0002
 * OQ3) drawn from the same process-local cost reservoir the router records into.
 * `getStats()` itself touches the DB, so we assert the embedded aggregate via its
 * source — `getModelCostStats()` — which `getStats()` returns under `modelCost`.
 */
describe('/admin/stats modelCost aggregate', () => {
  afterEach(() => {
    __resetModelCost();
  });

  it('reflects recorded per-call costs in the modelCost aggregate', () => {
    __resetModelCost();
    recordModelCost({ modelClass: 'fast', cost: 0.002 });
    recordModelCost({ modelClass: 'strong', cost: 0.05 });
    const modelCost = getModelCostStats();
    expect(modelCost.count).toBe(2);
    expect(modelCost.totalUsd).toBeCloseTo(0.052, 12);
    expect(modelCost.perClass.fast.count).toBe(1);
    expect(modelCost.perClass.strong.count).toBe(1);
  });
});

/**
 * Phase-1 exit-gate telemetry (§13.2, feeds #204). The math lives in `exit-gate.ts`
 * as pure functions precisely so each §13.2 criterion is verifiable with seeded
 * fixtures and (for windows) an injected `now` — no DB, no clock (M10).
 */
describe('exit-gate: pctWarmOrCooler (>70% target)', () => {
  it('counts every non-hot tier as demoted', () => {
    // 8 of 10 memories are warm-or-cooler → 80%.
    const pct = pctWarmOrCooler({ hot: 2, warm: 3, cool: 3, cold: 1, frozen: 1 });
    expect(pct).toBe(80);
  });

  it('returns 0 for an empty corpus (nothing to demote)', () => {
    expect(pctWarmOrCooler({})).toBe(0);
  });

  it('is 0 when everything is still HOT', () => {
    expect(pctWarmOrCooler({ hot: 5 })).toBe(0);
  });

  it('rounds to one decimal place', () => {
    // 1 of 3 warm → 33.333…% → 33.3.
    expect(pctWarmOrCooler({ hot: 2, warm: 1 })).toBeCloseTo(33.3, 5);
  });
});

describe('exit-gate: dismissalRate (<20% target)', () => {
  it('is dismissed / delivered as a percentage', () => {
    expect(dismissalRate(100, 15)).toBe(15);
  });

  it('rounds to one decimal', () => {
    expect(dismissalRate(3, 1)).toBeCloseTo(33.3, 5);
  });

  it('returns null (not 0) when nothing was delivered', () => {
    // No deliveries → n/a, never a misleading "0% dismissed" pass.
    expect(dismissalRate(0, 0)).toBeNull();
  });
});

describe('exit-gate: consecutiveNightStreak (14-night target)', () => {
  it('counts consecutive completed nights up to the latest', () => {
    const streak = consecutiveNightStreak(['2026-07-01', '2026-07-02', '2026-07-03']);
    expect(streak).toBe(3);
  });

  it('is order-independent and dedupes', () => {
    const streak = consecutiveNightStreak(['2026-07-03', '2026-07-01', '2026-07-02', '2026-07-03']);
    expect(streak).toBe(3);
  });

  it('stops at the first gap, counting only the most recent run', () => {
    // 07-01, then a gap, then 07-05..07-07 → streak is the trailing 3.
    const streak = consecutiveNightStreak(['2026-07-01', '2026-07-05', '2026-07-06', '2026-07-07']);
    expect(streak).toBe(3);
  });

  it('crosses a month boundary correctly', () => {
    const streak = consecutiveNightStreak(['2026-06-30', '2026-07-01']);
    expect(streak).toBe(2);
  });

  it('is 0 when nothing has completed', () => {
    expect(consecutiveNightStreak([])).toBe(0);
  });
});

describe('exit-gate: buildExitGateStats', () => {
  it('assembles all derivable metrics, targets, and caveats from seeded aggregates', () => {
    const stats = buildExitGateStats({
      memoriesByTier: { hot: 1, warm: 3, cool: 6 },
      notificationsDelivered30d: 50,
      notificationsDismissed30d: 5,
      insightsSurfacedLast7d: 2,
      completedConsolidationNights: ['2026-07-04', '2026-07-05', '2026-07-06'],
    });
    expect(stats.pctWarmOrCooler).toBe(90);
    expect(stats.dismissalRate30d).toBe(10);
    expect(stats.consolidationStreakNights).toBe(3);
    expect(stats.insightsSurfacedLast7d).toBe(2);
    expect(stats.targets).toEqual(EXIT_GATE_TARGETS);
    // Honest labelling of the non-derivable criteria, never a fabricated number.
    expect(stats.caveats.length).toBeGreaterThan(0);
  });

  it('reports dismissalRate30d as null when no notifications were delivered', () => {
    const stats = buildExitGateStats({
      memoriesByTier: { hot: 1 },
      notificationsDelivered30d: 0,
      notificationsDismissed30d: 0,
      insightsSurfacedLast7d: 0,
      completedConsolidationNights: [],
    });
    expect(stats.dismissalRate30d).toBeNull();
    expect(stats.consolidationStreakNights).toBe(0);
  });
});
