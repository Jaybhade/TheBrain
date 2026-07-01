import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-user budget caps (#106, ADR-0002 §2) — DB-backed enforcement at the model
 * router chokepoint. Gated on a reachable Postgres exactly like the other
 * `*.integration.test.ts`: when the DB is unreachable the suite skips so
 * `pnpm test` stays green. The Vitest globalSetup creates the `*_test` DB and
 * applies migrations (incl. 0009 budget columns).
 *
 * Covers the acceptance criteria:
 *   - AC1: a call that would exceed a user's budget is REJECTED before the
 *     provider is invoked (a fake provider proves it was never called).
 *   - AC2: spend PERSISTS across restart — re-read the `users.spend_usd` column
 *     and re-seed a fresh tracker from the DB (a simulated cold start).
 */

const databaseUrl = process.env.DATABASE_URL;

async function canConnect(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  const { default: postgres } = await import('postgres');
  const probe = postgres(url, { max: 1, connect_timeout: 3 });
  try {
    await probe`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}

const dbReachable = await canConnect(databaseUrl);

describe.skipIf(!dbReachable)('Per-user budget caps — reject over-budget calls (#106)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let router: typeof import('../src/platform/model-router/index.js');
  let budget: typeof import('../src/platform/model-router/budget.js');

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    router = await import('../src/platform/model-router/index.js');
    budget = await import('../src/platform/model-router/budget.js');
    sql = clientMod.sql;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /**
   * Seed a user with an explicit LOW monthly budget; returns the userId.
   *
   * `budget_reset_at` is pinned FAR in the future so the monthly-reset branch in
   * `DbBudgetStore.load` never fires during the test. The column DEFAULTs to
   * `now()` (the window is "due immediately", resetting on first use to the start
   * of next month), which entangles these spend-persistence assertions with the
   * reset-window timing — around a month boundary a load could re-zero `spend_usd`
   * mid-test and make an over-budget call wrongly succeed (a real intermittent CI
   * flake). These suites verify enforcement + persistence, not the reset cycle, so
   * we hold the window open; the reset itself is out of scope here.
   */
  async function seedUser(monthlyBudgetUsd: number): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO users (email, display_name, password_hash, monthly_budget_usd, spend_usd, budget_reset_at)
      VALUES (${`u-${randomUUID()}@test.local`}, 'Budget User', 'x', ${monthlyBudgetUsd}, 0, ${'2099-01-01T00:00:00Z'}::timestamptz)
      RETURNING id`;
    return row!.id;
  }

  // ── AC1: over-budget call rejected BEFORE the provider is invoked ──
  it('AC1: rejects an over-budget call with the typed error before the provider runs', async () => {
    const userId = await seedUser(0.05); // cap = $0.05
    // A spy provider proves the provider is/ isn't reached. We inject keys = {}
    // so the router resolves to the FAKE provider, then spy on its `answer`.
    const { FakeLlmProvider } = await import('../src/modules/memory/llm/index.js');
    const answerSpy = vi.spyOn(FakeLlmProvider.prototype, 'answer');

    const args = {
      class: 'strong' as const,
      query: 'hello',
      contexts: [{ id: 'm1', text: 'ctx' }],
      userId,
      route: 'recall',
      cost: 0.02, // injected per-call cost ($0.02 each)
    };

    // Two calls fit: 0 → 0.02 → 0.04 (both ≤ 0.05). Provider runs twice.
    await router.complete(args, {});
    await router.complete(args, {});
    expect(answerSpy).toHaveBeenCalledTimes(2);

    // Third call would be 0.04 + 0.02 = 0.06 > 0.05 → rejected BEFORE the provider.
    await expect(router.complete(args, {})).rejects.toBeInstanceOf(budget.BudgetExceededError);
    // The provider was NOT called a third time — rejection happened before it.
    expect(answerSpy).toHaveBeenCalledTimes(2);

    answerSpy.mockRestore();
  });

  // ── AC2: spend persists to the DB (source of truth) and survives restart ──
  it('AC2: spend persists to users.spend_usd and a cold-start tracker re-seeds from it', async () => {
    const userId = await seedUser(100); // generous cap so nothing is rejected here

    // Drive spend with a fresh tracker over the DB store; reconcileFraction tiny
    // so every recordSpend flushes (deterministic DB persistence for the assert).
    const tracker = new budget.BudgetTracker(new budget.DbBudgetStore(), {
      reconcileFraction: 0.0001,
    });
    const restore = router.setBudgetTracker(tracker);
    try {
      const args = {
        class: 'fast' as const,
        query: 'q',
        contexts: [{ id: 'm1', text: 'ctx' }],
        userId,
        route: 'ingest',
        cost: 1, // $1 per call
      };
      await router.complete(args, {});
      await router.complete(args, {});
      await router.complete(args, {}); // total $3
      await tracker.flush(userId); // ensure final reconcile

      // Source of truth: the DB column reflects the recorded spend.
      const [persisted] = await sql<{ spend_usd: number }[]>`
        SELECT spend_usd FROM users WHERE id = ${userId}`;
      expect(persisted!.spend_usd).toBeCloseTo(3, 5);

      // Simulate a RESTART: a brand-new tracker (empty in-memory counter) must
      // re-seed spend from the DB, so checkBudget sees the persisted $3.
      const coldStart = new budget.BudgetTracker(new budget.DbBudgetStore());
      // cap 100, spent 3 → a $96 call fits (3 + 96 = 99 ≤ 100)…
      await expect(coldStart.checkBudget(userId, 'ingest', 96)).resolves.toBeUndefined();
      // …but a $98 call breaches (3 + 98 = 101 > 100), proving spend survived restart.
      await expect(coldStart.checkBudget(userId, 'ingest', 98)).rejects.toBeInstanceOf(
        budget.BudgetExceededError,
      );
    } finally {
      router.setBudgetTracker(restore);
    }
  });

  // ── owner-scoping: one user's spend never affects another ──
  it('does not leak spend across users (owner-scoped)', async () => {
    const poor = await seedUser(1);
    const rich = await seedUser(1000);
    const tracker = new budget.BudgetTracker(new budget.DbBudgetStore(), {
      reconcileFraction: 0.0001,
    });
    const restore = router.setBudgetTracker(tracker);
    try {
      const mk = (userId: string) => ({
        class: 'fast' as const,
        query: 'q',
        contexts: [],
        userId,
        route: 'recall',
        cost: 1,
      });
      // poor spends to its cap.
      await router.complete(mk(poor), {});
      await expect(router.complete(mk(poor), {})).rejects.toBeInstanceOf(
        budget.BudgetExceededError,
      );
      // rich is unaffected.
      await expect(router.complete(mk(rich), {})).resolves.toBeDefined();
    } finally {
      router.setBudgetTracker(restore);
    }
  });
});
