import { afterEach, describe, expect, it } from 'vitest';
import { withTimeout } from './admin.service.js';
import {
  buildExitGateStats,
  consecutiveNightStreak,
  dismissalRate,
  dismissalRateByClass,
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

describe('exit-gate: dismissalRateByClass (#298)', () => {
  it('splits the dismissed/delivered rate per triage class', () => {
    const byClass = dismissalRateByClass([
      { triageClass: 'INTERRUPT', delivered: 10, dismissed: 1 }, // 10%
      { triageClass: 'TIMELY', delivered: 20, dismissed: 9 }, // 45%
      { triageClass: 'DIGEST', delivered: 4, dismissed: 0 }, // 0%
    ]);
    expect(byClass.INTERRUPT).toBe(10);
    expect(byClass.TIMELY).toBe(45);
    expect(byClass.DIGEST).toBe(0);
  });

  it('always includes the three deliverable classes; a class with no deliveries is null', () => {
    const byClass = dismissalRateByClass([{ triageClass: 'TIMELY', delivered: 5, dismissed: 1 }]);
    expect(Object.keys(byClass).sort()).toEqual(['DIGEST', 'INTERRUPT', 'TIMELY']);
    expect(byClass.TIMELY).toBe(20);
    expect(byClass.INTERRUPT).toBeNull();
    expect(byClass.DIGEST).toBeNull();
  });

  it('surfaces pre-#297 unclassified rows under UNCLASSIFIED rather than dropping them', () => {
    const byClass = dismissalRateByClass([{ triageClass: null, delivered: 8, dismissed: 2 }]);
    expect(byClass.UNCLASSIFIED).toBe(25);
  });
});

describe('exit-gate: buildExitGateStats', () => {
  it('assembles all derivable metrics, targets, and caveats from seeded aggregates', () => {
    const stats = buildExitGateStats({
      memoriesByTier: { hot: 1, warm: 3, cool: 6 },
      notificationsDelivered30d: 50,
      notificationsDismissed30d: 5,
      notificationOutcomesByClass: [
        { triageClass: 'INTERRUPT', delivered: 20, dismissed: 1 }, // 5%
        { triageClass: 'TIMELY', delivered: 30, dismissed: 4 }, // 13.3%
      ],
      notificationOutcomeTally: [
        { outcome: 'engaged', count: 7 },
        { outcome: 'glad', count: 3 },
        { outcome: 'not-useful', count: 2 },
        { outcome: 'snoozed', count: 5 },
        { outcome: null, count: 33 },
      ],
      insightsSurfacedLast7d: 2,
      gladRatedLast7d: 4,
      completedConsolidationNights: ['2026-07-04', '2026-07-05', '2026-07-06'],
      consolidationIncidents14d: 0,
    });
    expect(stats.pctWarmOrCooler).toBe(90);
    // Overall rate unchanged (byte-for-byte, AC2 regression): 5/50 → 10%.
    expect(stats.dismissalRate30d).toBe(10);
    // Per-class split (AC1).
    expect(stats.dismissalByClass.INTERRUPT).toBe(5);
    expect(stats.dismissalByClass.TIMELY).toBeCloseTo(13.3, 5);
    expect(stats.dismissalByClass.DIGEST).toBeNull();
    // Outcome breakdown (AC3): a snoozed bucket at 0, distinct from dismissed.
    expect(stats.outcomeBreakdown.delivered).toBe(50);
    expect(stats.outcomeBreakdown.dismissed).toBe(5);
    expect(stats.outcomeBreakdown.engaged).toBe(7);
    expect(stats.outcomeBreakdown.glad).toBe(3);
    expect(stats.outcomeBreakdown.notUseful).toBe(2);
    // #300: snoozed re-defers are counted (from the tally), not hardcoded 0.
    expect(stats.outcomeBreakdown.snoozed).toBe(5);
    expect(stats.consolidationStreakNights).toBe(3);
    // #309: the "zero data-loss incidents" half of §13.2 crit 3, passed through.
    expect(stats.consolidationIncidents14d).toBe(0);
    expect(stats.insightsSurfacedLast7d).toBe(2);
    // #299: the direct "glad it told me" weekly count, passed through.
    expect(stats.gladRatedLast7d).toBe(4);
    expect(stats.targets).toEqual(EXIT_GATE_TARGETS);
    // Honest labelling of the non-derivable criteria, never a fabricated number.
    expect(stats.caveats.length).toBeGreaterThan(0);
    // AC4 (#298): the "per-class breakdown is not recorded" caveat is gone.
    expect(stats.caveats.some((c) => /per-class|breakdown are not recorded/i.test(c))).toBe(false);
    // AC3 (#299): the "glad rating not captured" caveat is gone — it is now recorded.
    expect(stats.caveats.some((c) => /glad it told me|not captured/i.test(c))).toBe(false);
    // #308: the "HOT sub-200ms latency" caveat is gone — it is now measured via
    // `recallLatency`; only the graph-walk eval criterion remains a caveat.
    expect(stats.caveats.some((c) => /sub-200ms|HOT recall/i.test(c))).toBe(false);
    expect(stats.targets.hotRecallLatencyMs).toBe(200);
  });

  it('reports dismissalRate30d as null when no notifications were delivered', () => {
    const stats = buildExitGateStats({
      memoriesByTier: { hot: 1 },
      notificationsDelivered30d: 0,
      notificationsDismissed30d: 0,
      notificationOutcomesByClass: [],
      notificationOutcomeTally: [],
      insightsSurfacedLast7d: 0,
      gladRatedLast7d: 0,
      completedConsolidationNights: [],
      consolidationIncidents14d: 0,
    });
    expect(stats.dismissalRate30d).toBeNull();
    // Every deliverable class is present but null when nothing was delivered.
    expect(stats.dismissalByClass).toEqual({ INTERRUPT: null, TIMELY: null, DIGEST: null });
    expect(stats.outcomeBreakdown.snoozed).toBe(0);
    expect(stats.consolidationStreakNights).toBe(0);
  });
});
