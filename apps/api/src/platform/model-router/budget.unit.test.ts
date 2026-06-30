import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetExceededError, BudgetTracker, type BudgetStore } from './budget.js';

/**
 * Hermetic unit tests for the per-user + per-route budget tracker (#106,
 * ADR-0002 §2). These exercise the in-memory counter, the threshold-cross
 * reconciliation policy, and the typed-error rejection WITHOUT a database — the
 * DB is faked via an injectable {@link BudgetStore}. The DB-backed
 * persistence/restart path is covered by the integration test.
 */

/** A fake store standing in for the `users` budget columns. */
function fakeStore(seed?: Partial<{ budget: number; spend: number }>): BudgetStore & {
  budget: number;
  spend: number;
  loads: number;
  flushes: number;
} {
  return {
    budget: seed?.budget ?? 1000,
    spend: seed?.spend ?? 0,
    loads: 0,
    flushes: 0,
    async load(_userId: string) {
      this.loads += 1;
      return { monthlyBudgetUsd: this.budget, spendUsd: this.spend };
    },
    async flush(_userId: string, spendUsd: number) {
      this.flushes += 1;
      this.spend = spendUsd;
    },
  };
}

describe('BudgetTracker (#106)', () => {
  let store: ReturnType<typeof fakeStore>;

  beforeEach(() => {
    store = fakeStore({ budget: 10, spend: 0 });
  });

  describe('checkBudget — rejection BEFORE the call', () => {
    it('allows a call that fits under the cap', async () => {
      const tracker = new BudgetTracker(store);
      await expect(tracker.checkBudget('u1', 'recall', 1)).resolves.toBeUndefined();
    });

    it('throws BudgetExceededError when current + estimated would breach the cap', async () => {
      store.spend = 9.5;
      const tracker = new BudgetTracker(store);
      // 9.5 + 1 = 10.5 > 10 → reject.
      await expect(tracker.checkBudget('u1', 'recall', 1)).rejects.toBeInstanceOf(BudgetExceededError);
    });

    it('allows a call landing EXACTLY on the cap (boundary is inclusive)', async () => {
      store.spend = 9;
      const tracker = new BudgetTracker(store);
      // 9 + 1 = 10, not > 10 → allowed.
      await expect(tracker.checkBudget('u1', 'recall', 1)).resolves.toBeUndefined();
    });

    it('seeds the in-memory counter from the store on first touch (one load)', async () => {
      store.spend = 2;
      const tracker = new BudgetTracker(store);
      await tracker.checkBudget('u1', 'recall', 1);
      await tracker.checkBudget('u1', 'recall', 1);
      // The DB is read once to seed; subsequent checks hit the in-memory counter.
      expect(store.loads).toBe(1);
    });
  });

  describe('recordSpend — accumulation drives the cap', () => {
    it('accumulates spend so a later checkBudget rejects once over the cap', async () => {
      const tracker = new BudgetTracker(store);
      // Drive spend to the cap.
      for (let i = 0; i < 10; i += 1) {
        await tracker.checkBudget('u1', 'recall', 1);
        await tracker.recordSpend('u1', 'recall', 1);
      }
      // Now at 10/10 — the next call would breach.
      await expect(tracker.checkBudget('u1', 'recall', 0.01)).rejects.toBeInstanceOf(
        BudgetExceededError,
      );
    });
  });

  describe('threshold-cross reconciliation — not a DB write per call', () => {
    it('does not flush on every recordSpend; flushes only when Δ crosses the threshold', async () => {
      // budget 10, reconcile fraction 0.1 → flush every $1 of accumulated delta.
      const tracker = new BudgetTracker(store, { reconcileFraction: 0.1 });
      await tracker.checkBudget('u1', 'recall', 0.3);
      await tracker.recordSpend('u1', 'recall', 0.3); // Δ=0.3 < 1 → no flush
      await tracker.recordSpend('u1', 'recall', 0.3); // Δ=0.6 < 1 → no flush
      expect(store.flushes).toBe(0);
      await tracker.recordSpend('u1', 'recall', 0.5); // Δ=1.1 ≥ 1 → flush
      expect(store.flushes).toBe(1);
      expect(store.spend).toBeCloseTo(1.1, 5);
    });

    it('flush() persists the accumulated counter and resets the unflushed delta', async () => {
      const tracker = new BudgetTracker(store, { reconcileFraction: 0.1 });
      await tracker.recordSpend('u1', 'recall', 0.5);
      await tracker.flush('u1'); // explicit flush even though below threshold
      expect(store.flushes).toBe(1);
      expect(store.spend).toBeCloseTo(0.5, 5);
      // A subsequent small spend should NOT immediately flush again (delta reset).
      await tracker.recordSpend('u1', 'recall', 0.1);
      expect(store.flushes).toBe(1);
    });
  });

  describe('owner-scoping — no cross-user leakage', () => {
    it('tracks spend per userId independently', async () => {
      const multiStore: BudgetStore = {
        async load(userId) {
          return { monthlyBudgetUsd: 10, spendUsd: userId === 'rich' ? 0 : 9.9 };
        },
        flush: vi.fn(async () => {}),
      };
      const tracker = new BudgetTracker(multiStore);
      // 'poor' is near the cap; 'rich' is empty — neither affects the other.
      await expect(tracker.checkBudget('poor', 'recall', 1)).rejects.toBeInstanceOf(
        BudgetExceededError,
      );
      await expect(tracker.checkBudget('rich', 'recall', 1)).resolves.toBeUndefined();
    });
  });

  describe('per-route concept', () => {
    it('accepts distinct routes; spend is summed per user across routes', async () => {
      const tracker = new BudgetTracker(store);
      await tracker.checkBudget('u1', 'ingest', 1);
      await tracker.recordSpend('u1', 'ingest', 5);
      await tracker.recordSpend('u1', 'recall', 5);
      // 10 total spent across both routes → next call breaches the per-USER cap.
      await expect(tracker.checkBudget('u1', 'recall', 0.01)).rejects.toBeInstanceOf(
        BudgetExceededError,
      );
    });
  });
});
