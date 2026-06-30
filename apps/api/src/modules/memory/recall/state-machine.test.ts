import { describe, expect, it } from 'vitest';
import { planFor } from './planner.js';
import { runPlan, withBudget } from './state-machine.js';

/**
 * Hermetic, deterministic tests for the budget-enforcing execution skeleton
 * (#140, AC2 — ADR-0005 §05.2 "the plan is a budget, not a guess"). The point
 * proven here: a doorway runner that exceeds its budget slice is DROPPED and the
 * machine returns whatever the in-budget doorways produced — it degrades, it
 * does not throw or time out.
 *
 * Determinism: tiny budget (20ms) + a runner that resolves well past it (100ms),
 * so the slow one is reliably cancelled while the fast one is reliably kept. No
 * network, no real doorways — runners are injected fakes.
 */

describe('withBudget', () => {
  it('resolves the value when the thunk finishes within budget', async () => {
    const out = await withBudget(() => Promise.resolve('ok'), 50);
    expect(out).toEqual({ ok: true, value: 'ok' });
  });

  it('drops (does not throw) when the thunk exceeds budget', async () => {
    const slow = () => new Promise<string>((r) => setTimeout(() => r('late'), 100));
    const out = await withBudget(slow, 20);
    expect(out.ok).toBe(false);
  });

  it('reports a thrown runner as not-ok rather than propagating', async () => {
    const out = await withBudget(() => Promise.reject(new Error('boom')), 50);
    expect(out.ok).toBe(false);
  });
});

describe('runPlan (budget-bounded fan-out skeleton)', () => {
  it('drops the over-budget doorway and still returns the fast one (AC2)', async () => {
    const plan = planFor('when did I last call mom?'); // TEMPORAL: temporal primary + filters
    const fast = () => Promise.resolve([{ objectId: 'm-1', score: 0.9 }]);
    const slow = () =>
      new Promise<Array<{ objectId: string; score: number }>>((r) =>
        setTimeout(() => r([{ objectId: 'm-2', score: 0.8 }]), 100),
      );

    const result = await runPlan(
      { ...plan, budgetMs: 20 },
      {
        // `temporal` is fast and in-budget; `vector` sleeps past the slice.
        temporal: fast,
        vector: slow,
        keyword: fast,
      },
    );

    // The machine returned (no throw) with the fast doorways' hits…
    expect(result.results.temporal).toEqual([{ objectId: 'm-1', score: 0.9 }]);
    expect(result.results.keyword).toEqual([{ objectId: 'm-1', score: 0.9 }]);
    // …and the slow doorway was dropped, recorded as such.
    expect(result.results.vector).toBeUndefined();
    expect(result.dropped).toContain('vector');
  });

  it('skips planned doorways that have no injected runner (degrade)', async () => {
    const plan = planFor("What's Dr. Reyes' office number?"); // LOOKUP: keyword + vector
    const fast = () => Promise.resolve([{ objectId: 'm-1', score: 0.9 }]);

    // Only provide a runner for `keyword`; `vector` is planned but unwired.
    const result = await runPlan(plan, { keyword: fast });
    expect(result.results.keyword).toBeDefined();
    expect(result.results.vector).toBeUndefined();
  });

  it('never throws when every doorway is over budget — returns empty, degraded', async () => {
    const plan = planFor("What's Dr. Reyes' office number?");
    const slow = () =>
      new Promise<Array<{ objectId: string; score: number }>>((r) =>
        setTimeout(() => r([{ objectId: 'x', score: 1 }]), 100),
      );

    const result = await runPlan({ ...plan, budgetMs: 20 }, { keyword: slow, vector: slow });
    expect(Object.keys(result.results)).toHaveLength(0);
    expect(result.dropped.sort()).toEqual(['keyword', 'vector']);
  });
});
