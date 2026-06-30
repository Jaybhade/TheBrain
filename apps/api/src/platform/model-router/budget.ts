/**
 * Per-user + per-route budget caps (#106, ADR-0002 §2). The model router is the
 * ONE chokepoint that enforces spend ceilings: before a provider call it asks
 * {@link BudgetTracker.checkBudget}; after a successful call it reports cost via
 * {@link BudgetTracker.recordSpend}.
 *
 * Source of truth vs hot path (ADR-0002 §2):
 *   - The per-user `users.monthly_budget_usd` / `users.spend_usd` columns are the
 *     SOURCE OF TRUTH — they survive restart.
 *   - This tracker keeps an IN-MEMORY counter per (user, route) as the hot-path
 *     cache. It is SEEDED from the DB on first touch (so spend survives restart:
 *     a cold start re-reads `spend_usd`) and RECONCILED back to the DB on
 *     threshold-cross — NOT a DB write per call.
 *
 * Enforcement is per-USER: the cap is `monthly_budget_usd`, and a user's total
 * spend is the sum of their per-route counters. Per-route ceilings (rate-shaping,
 * not billing) may stay purely in-memory and are out of scope to enforce here.
 *
 * SCOPE (#106 = enforcement only): cost is an INJECTED input. The accurate
 * per-call cost model + `/admin/stats` cost telemetry are the SEPARATE next
 * ticket (#107); `recordSpend(cost)` is the clean seam #107 will feed.
 */

/** A route a model call is attributed to (rate-shaping bucket; free string). */
export type BudgetRoute = string;

/**
 * MINIMAL per-call cost input for #106 (enforcement only). This is a deliberately
 * crude flat-per-class estimate so spend can be tracked and a cap enforced —
 * NOT a token-pricing model. The accurate per-call cost computation is #107,
 * which will replace this by feeding {@link BudgetTracker.recordSpend} a real
 * cost; the `estimateCost` / `recordSpend(cost)` pair is the seam left for it.
 *
 * `strong` is priced higher than `fast` so the §12 cardinal-sin (a strong model
 * on the ingest path) trips a cap sooner — purely indicative numbers.
 */
const COST_ESTIMATE_USD: Readonly<Record<string, number>> = {
  fast: 0.001,
  strong: 0.01,
};

/** Crude flat per-class cost estimate (USD). Falls back to the `fast` price. */
export function estimateCost(modelClass: string): number {
  return COST_ESTIMATE_USD[modelClass] ?? COST_ESTIMATE_USD.fast!;
}

/**
 * The persistence seam for budget state. The production implementation reads and
 * writes the `users` budget columns; tests inject a fake so the counter/threshold
 * logic is exercised without a database.
 */
export interface BudgetStore {
  /** Read a user's cap + current persisted spend (the DB source of truth). */
  load(userId: string): Promise<{ monthlyBudgetUsd: number; spendUsd: number }>;
  /** Persist a user's accumulated spend (reconciliation). */
  flush(userId: string, spendUsd: number): Promise<void>;
}

/** Tuning for the in-memory counter's reconciliation cadence. */
export interface BudgetTrackerOptions {
  /**
   * Flush to the DB once the UNFLUSHED delta for a user reaches this fraction of
   * their monthly budget. Default 0.1 (every ~10% of the cap) — a simple,
   * documented threshold-cross policy that avoids a DB write per call while
   * keeping the persisted value within ~10% of the live counter.
   */
  readonly reconcileFraction?: number;
}

/** Typed rejection thrown when a call would breach a user's budget cap. */
export class BudgetExceededError extends Error {
  /** HTTP mapping hint for the controller path (402 Payment Required). */
  readonly statusCode = 402;
  readonly code = 'BUDGET_EXCEEDED';

  constructor(
    readonly userId: string,
    readonly route: BudgetRoute,
    readonly currentSpend: number,
    readonly estimatedCost: number,
    readonly monthlyBudgetUsd: number,
  ) {
    super(
      `Budget exceeded for user ${userId} on route '${route}': ` +
        `${currentSpend.toFixed(4)} + ${estimatedCost.toFixed(4)} > ${monthlyBudgetUsd} USD`,
    );
    this.name = 'BudgetExceededError';
  }
}

/** Per-user in-memory state: the cap, per-route counters, and the unflushed delta. */
interface UserBudgetState {
  monthlyBudgetUsd: number;
  /** Live spend per route since seeding (the hot-path cache). */
  readonly perRoute: Map<BudgetRoute, number>;
  /** Spend NOT yet reconciled to the DB; reset to 0 on flush. */
  unflushed: number;
}

const DEFAULT_RECONCILE_FRACTION = 0.1;

/**
 * The per-user + per-route budget tracker. One instance per process; the model
 * router owns the singleton. Seeds lazily from {@link BudgetStore} and reconciles
 * on threshold-cross.
 */
export class BudgetTracker {
  private readonly states = new Map<string, UserBudgetState>();
  private readonly loading = new Map<string, Promise<UserBudgetState>>();
  private readonly reconcileFraction: number;

  constructor(
    private readonly store: BudgetStore,
    options: BudgetTrackerOptions = {},
  ) {
    this.reconcileFraction = options.reconcileFraction ?? DEFAULT_RECONCILE_FRACTION;
  }

  /** Total live spend for a user across all routes (the value enforced vs cap). */
  private totalSpend(state: UserBudgetState): number {
    let sum = 0;
    for (const v of state.perRoute.values()) sum += v;
    return sum;
  }

  /**
   * Seed (once) and return the in-memory state for a user. Concurrent first
   * touches share a single load so spend is never double-seeded. On a cold
   * start the spend is re-read from the DB column here — that is how spend
   * SURVIVES RESTART.
   */
  private async ensure(userId: string): Promise<UserBudgetState> {
    const existing = this.states.get(userId);
    if (existing) return existing;

    const inFlight = this.loading.get(userId);
    if (inFlight) return inFlight;

    const load = (async (): Promise<UserBudgetState> => {
      const { monthlyBudgetUsd, spendUsd } = await this.store.load(userId);
      // Re-check: another awaiter may have created the state meanwhile.
      const already = this.states.get(userId);
      if (already) return already;
      const state: UserBudgetState = {
        monthlyBudgetUsd,
        perRoute: new Map([['__seed__', spendUsd]]),
        unflushed: 0,
      };
      this.states.set(userId, state);
      return state;
    })();
    this.loading.set(userId, load);
    try {
      return await load;
    } finally {
      this.loading.delete(userId);
    }
  }

  /**
   * Reject (throw {@link BudgetExceededError}) when `currentSpend + estimatedCost`
   * would exceed the user's `monthly_budget_usd`. Called BEFORE the provider
   * call. The boundary is inclusive — landing exactly on the cap is allowed.
   */
  async checkBudget(userId: string, route: BudgetRoute, estimatedCost: number): Promise<void> {
    const state = await this.ensure(userId);
    const current = this.totalSpend(state);
    if (current + estimatedCost > state.monthlyBudgetUsd) {
      throw new BudgetExceededError(userId, route, current, estimatedCost, state.monthlyBudgetUsd);
    }
  }

  /**
   * Record actual (or estimated) cost for a successful call: increments the
   * in-memory per-(user,route) counter and reconciles to the DB on
   * threshold-cross (unflushed delta ≥ reconcileFraction × budget). This is the
   * seam #107's real cost model feeds.
   */
  async recordSpend(userId: string, route: BudgetRoute, cost: number): Promise<void> {
    if (cost <= 0) return;
    const state = await this.ensure(userId);
    state.perRoute.set(route, (state.perRoute.get(route) ?? 0) + cost);
    state.unflushed += cost;

    const threshold = state.monthlyBudgetUsd * this.reconcileFraction;
    if (state.unflushed >= threshold) {
      await this.flush(userId);
    }
  }

  /**
   * Reconcile a user's live counter into the DB `spend_usd` column and reset the
   * unflushed delta. Persists the FULL accumulated total (idempotent set, not an
   * increment) so the DB value always reflects the live counter at flush time.
   */
  async flush(userId: string): Promise<void> {
    const state = this.states.get(userId);
    if (!state) return;
    await this.store.flush(userId, this.totalSpend(state));
    state.unflushed = 0;
  }

  /** Flush every tracked user (e.g. on graceful shutdown). */
  async flushAll(): Promise<void> {
    await Promise.all([...this.states.keys()].map((u) => this.flush(u)));
  }

  /** Drop the in-memory cache (test seam: simulate a cold restart re-seeding from DB). */
  reset(): void {
    this.states.clear();
    this.loading.clear();
  }
}

/**
 * Production {@link BudgetStore} over the `users` budget columns (the source of
 * truth). Reads/writes raw SQL via the shared postgres-js client.
 *
 * Monthly ROLLING reset: on `load`, if `now >= budget_reset_at` the row's
 * `spend_usd` is zeroed and `budget_reset_at` advanced one month (catching up
 * past anchors), so a stale window starts the new month at 0. `flush` writes the
 * accumulated counter back to `spend_usd`. Raw `Date` params are bound as
 * `…toISOString()::timestamptz` — the driver rejects raw Date instances.
 */
export class DbBudgetStore implements BudgetStore {
  // Lazily imported so this module stays unit-testable without a DB connection.
  private async sqlClient() {
    const { sql } = await import('../../db/client.js');
    return sql;
  }

  async load(userId: string): Promise<{ monthlyBudgetUsd: number; spendUsd: number }> {
    const sql = await this.sqlClient();
    const nowIso = new Date().toISOString();
    // Roll the window forward when due, then read. A single statement keeps the
    // reset atomic with the read.
    const rows = await sql<{ monthly_budget_usd: number; spend_usd: number }[]>`
      UPDATE users
         SET spend_usd = CASE WHEN budget_reset_at <= ${nowIso}::timestamptz THEN 0 ELSE spend_usd END,
             budget_reset_at = CASE
               WHEN budget_reset_at <= ${nowIso}::timestamptz
               THEN date_trunc('month', ${nowIso}::timestamptz) + interval '1 month'
               ELSE budget_reset_at END,
             updated_at = now()
       WHERE id = ${userId}
       RETURNING monthly_budget_usd, spend_usd`;
    const row = rows[0];
    if (!row) {
      // No such user (e.g. a synthetic id in a unit-ish path): treat as a
      // generous, never-tripping budget so callers without a budget row aren't
      // suddenly rejected (the default-budget decision).
      return { monthlyBudgetUsd: Number.POSITIVE_INFINITY, spendUsd: 0 };
    }
    return { monthlyBudgetUsd: row.monthly_budget_usd, spendUsd: row.spend_usd };
  }

  async flush(userId: string, spendUsd: number): Promise<void> {
    const sql = await this.sqlClient();
    await sql`
      UPDATE users SET spend_usd = ${spendUsd}, updated_at = now() WHERE id = ${userId}`;
  }
}

/**
 * The process-wide budget tracker the model router uses (#106). Backed by the
 * DB store (source of truth). Singleton so the in-memory counter is shared
 * across all call sites in this instance.
 */
export const defaultBudgetTracker = new BudgetTracker(new DbBudgetStore());
