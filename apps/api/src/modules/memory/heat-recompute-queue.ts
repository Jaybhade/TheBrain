import { PgBoss, type Job } from 'pg-boss';
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { bucketWithHysteresis, computeHeat, tierForHeat } from '@thebrain/core';
import type { MemoryType, Tier } from '@thebrain/types';
import { db } from '../../db/client.js';
import { memories, users } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';

/**
 * Scheduled heat recompute + re-tier job (#132, ADR-0003 §06.4). This is the
 * DEMOTION half of "slow forgetting": #131 built the cheap synchronous on-access
 * re-warm (recall snaps an object to HOT); THIS periodic job recomputes heat for
 * stale objects and re-tiers anything that crossed a band — so an object you
 * never touch cools and demotes on its own. Without it, heat is frozen-at-capture
 * for anything you don't actively recall.
 *
 * Per ADR-0003 we run on pg-boss (already the queue substrate) rather than
 * Temporal; the §06 spec names Temporal, but adopting it is a separate §02.5 P08
 * graduation shared with consolidation (#81). So we hand-roll idempotent,
 * resumable batches on pg-boss now.
 *
 * IDEMPOTENT (AC3) by construction: heat is a PURE function of (now, row) — the
 * §06.1 decay evaluated at a fixed `now` yields the same value no matter how many
 * times it runs. This job is NOT a decrement. Re-running within a cycle re-derives
 * the identical heat, and because each processed row's `heat_at` is advanced to
 * `now`, it drops out of the stale set and is not reprocessed.
 *
 * RESUMABLE + never a full-corpus scan (AC2): the candidate SELECT reads ONLY
 * stale rows (heat_at older than its tier's recompute interval, or touched since
 * last calc), bounded to {@link RECOMPUTE_BATCH_SIZE} per chunk. A crash mid-cycle
 * just leaves the unprocessed rows still stale, so the next run picks up from
 * there — no separate cursor is needed.
 *
 * SCOPE (Phase 1): objects whose decayed heat lands below COOL stay PHYSICALLY in
 * COOL (the `tier` column floors at 'cool'). The COLD/FROZEN freeze/thaw (physical
 * eviction to object storage) is Phase 2 (#46) — out of scope here.
 *
 * Mirrors {@link ../memory/purge-queue.ts}: an exported, testable
 * {@link runHeatRecompute}({ now }) with an injectable fixed clock for hermetic
 * tests, plus {@link startHeatRecomputeWorker} that schedules it on pg-boss.
 */

export const HEAT_RECOMPUTE_QUEUE = 'heat-recompute';

/** Milliseconds per day — used to derive `overdueDays` from `(now − ttl_at)` (§06.7). */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Same retry/backoff policy as the purge/encode queues; the job is idempotent. */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/** Max rows recomputed per chunk (§06.4 "500-row batches"). */
export const RECOMPUTE_BATCH_SIZE = 500;

/**
 * A hard ceiling on chunks processed per user per cycle — a guard against a
 * pathological backlog (or a bug) turning one firing into an unbounded loop. At
 * {@link RECOMPUTE_BATCH_SIZE} × this, a single cycle reconciles up to 5M rows for
 * one user; anything beyond that waits for the next scheduled firing (still
 * resumable — the leftover rows stay stale).
 */
const MAX_CHUNKS_PER_USER = 10_000;

/** The smallest legal `user_freq_norm`: `log(1 + 1) = ln2`, avoiding div-by-zero. */
const USER_FREQ_NORM_FLOOR = Math.LN2;

/**
 * Per-tier staleness budget in MILLISECONDS — how stale each tier's `heat` may
 * get before the job recomputes it (§06.4 cadence). Hot objects are reconciled
 * often (they move fast and drive recall); cold/frozen rarely (they barely
 * change). A row is a candidate when `heat_at` is older than its tier's budget.
 * `frozen` shares COLD's cadence (it is a read-only floor this phase). Overridable
 * via `HEAT_RECOMPUTE_*` env so tests can use tiny values against a fixed clock.
 */
export function recomputeInterval(tier: Tier): number {
  const H = 60 * 60 * 1000;
  const D = 24 * H;
  switch (tier) {
    case 'hot':
      return env.HEAT_RECOMPUTE_HOT_HOURS * H;
    case 'warm':
      return env.HEAT_RECOMPUTE_WARM_HOURS * H;
    case 'cool':
      return env.HEAT_RECOMPUTE_COOL_DAYS * D;
    case 'cold':
    case 'frozen':
      return env.HEAT_RECOMPUTE_COLD_DAYS * D;
  }
}

/**
 * Re-tier a recomputed heat, then FLOOR the physical tier at 'cool' (Phase 1, §06.4
 * scope): {@link tierForHeat} may return 'cold'/'frozen', but there is no physical
 * freeze/eviction yet (#46 Phase 2), so a below-COOL object stays in COOL. Pure so
 * the floor is unit-testable in isolation.
 */
export function floorTier(heat: number): Tier {
  const tier = tierForHeat(heat);
  return tier === 'cold' || tier === 'frozen' ? 'cool' : tier;
}

/**
 * Per-tier minimum dwell time in MILLISECONDS (§06.5, ADR-0003): after an
 * automatic tier move, an object is PINNED for this long — any re-eval inside the
 * window is a no-op, so an object cannot flap between tiers faster than its dwell.
 * HOT 1h / WARM 6h / COOL 24h. Cold/frozen reuse COOL's 24h (they don't occur this
 * phase — the below-COOL {@link floorTier} keeps every automatic result at ≥ COOL —
 * but a sensible default keeps the helper total). Pure so it is unit-testable.
 *
 * Only gates AUTOMATIC drift — the on-access re-warm (#131) forces HOT and never
 * consults this. A shorter dwell for hotter tiers matches the §06 asymmetry: HOT
 * objects move fast, COOL ones are near-quiescent.
 */
export function minDwellMs(tier: Tier): number {
  const H = 60 * 60 * 1000;
  switch (tier) {
    case 'hot':
      return 1 * H; // 1h
    case 'warm':
      return 6 * H; // 6h
    case 'cool':
    case 'cold':
    case 'frozen':
      return 24 * H; // 24h (cold/frozen reuse COOL — they don't occur this phase)
  }
}

/**
 * Has an object's per-tier dwell window elapsed at `now` (§06.5)? An automatic
 * tier move is allowed only when this returns true. A move is permitted when the
 * object has never moved (`tierChangedAt == null`, e.g. never re-tiered) OR when
 * `tierChangedAt + minDwellMs(currentTier) <= now`. Within the window the move is
 * suppressed (a no-op) — but the caller still recomputes `heat`/`heat_at`; only the
 * tier MOVE is gated, never the heat recompute. Pure mirror of the gate so it is
 * unit-testable in isolation.
 */
export function dwellElapsed(
  currentTier: Tier,
  tierChangedAt: Date | null,
  now: Date,
): boolean {
  if (tierChangedAt === null) return true; // never moved → not pinned
  return tierChangedAt.getTime() + minDwellMs(currentTier) <= now.getTime();
}

/**
 * Is a row a recompute candidate at `now`? Pure mirror of the SQL predicate so it
 * is unit-testable: stale (`heat_at` older than its tier's interval, or never
 * computed) OR touched since last calc (`last_accessed_at > heat_at`). A
 * just-recomputed row (`heat_at === now`) is NOT a candidate — this is what makes
 * a second immediate run a no-op (AC2/AC3).
 */
export function isStaleCandidate(
  row: { tier: Tier; heatAt: Date | null; lastAccessedAt: Date | null },
  now: Date,
): boolean {
  if (row.heatAt === null) return true; // never computed → always stale
  const staleBefore = now.getTime() - recomputeInterval(row.tier);
  if (row.heatAt.getTime() < staleBefore) return true;
  if (row.lastAccessedAt !== null && row.lastAccessedAt.getTime() > row.heatAt.getTime()) {
    return true;
  }
  return false;
}

/** A structured audit record of one recompute cycle. */
export interface HeatRecomputeSummary {
  /** The instant the cycle used as `now` (all heat evaluated at this clock). */
  now: string;
  /** How many distinct users had at least one stale candidate this cycle. */
  usersScanned: number;
  /** How many rows had their heat recomputed. */
  recomputedCount: number;
  /** How many of those crossed a band and were re-tiered (demoted or promoted). */
  reTieredCount: number;
}

/**
 * The per-user candidate SELECT (§06.4): ONLY stale rows, owner-scoped (#110) and
 * active-only (#111), ordered by tier priority (hottest first) then oldest
 * `heat_at`, capped at `LIMIT`. Never the full corpus. Exported so a test can
 * assert the batch is ≤500 and a fresh (just-recomputed) row is not reselected.
 *
 * The stale predicate is: never computed (`heat_at IS NULL`) OR its tier's
 * recompute interval has elapsed (`heat_at < now − recomputeInterval(tier)`) OR
 * touched since last calc (`last_accessed_at > heat_at`). The tier interval is
 * expressed per-row via a CASE so a single indexable scan handles all tiers.
 */
export async function selectStaleCandidates(
  userId: string,
  now: Date,
  limit = RECOMPUTE_BATCH_SIZE,
): Promise<
  Array<{
    id: string;
    type: MemoryType;
    tier: Tier;
    salience: number;
    accessCount: number;
    heat: number;
    heatAt: Date | null;
    tierChangedAt: Date | null;
    lastAccessedAt: Date | null;
    createdAt: Date;
    ttlAt: Date | null;
  }>
> {
  const nowIso = now.toISOString();
  // Per-tier staleness threshold as a SQL interval, driven by the same env the
  // pure `recomputeInterval` reads (kept in lock-step). `heat_at < now − interval`.
  const staleCutoff = sql`(
    ${nowIso}::timestamptz - (CASE ${memories.tier}
      WHEN 'hot'  THEN ${env.HEAT_RECOMPUTE_HOT_HOURS} * interval '1 hour'
      WHEN 'warm' THEN ${env.HEAT_RECOMPUTE_WARM_HOURS} * interval '1 hour'
      WHEN 'cool' THEN ${env.HEAT_RECOMPUTE_COOL_DAYS} * interval '1 day'
      ELSE ${env.HEAT_RECOMPUTE_COLD_DAYS} * interval '1 day'
    END)
  )`;

  const rows = await db
    .select({
      id: memories.id,
      type: memories.type,
      tier: memories.tier,
      salience: memories.salience,
      accessCount: memories.accessCount,
      heat: memories.heat,
      heatAt: memories.heatAt,
      // Read by the dwell gate (§06.5): an automatic move is suppressed until
      // `tier_changed_at + minDwellMs(tier)` elapses.
      tierChangedAt: memories.tierChangedAt,
      lastAccessedAt: memories.lastAccessedAt,
      createdAt: memories.createdAt,
      // Read by the forgetting GC (§06.7, #134): when non-null and `now > ttl_at`
      // the decay rate accelerates (`λ_eff = λ · (1 + overdueDays)`). null = never
      // expires (no acceleration). Set at capture by #99's `resolveTtl`.
      ttlAt: memories.ttlAt,
    })
    .from(memories)
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.status, 'active'),
        or(
          // Never computed — always a candidate (seeds heat_at on first sweep).
          isNull(memories.heatAt),
          // Its tier's recompute interval has elapsed.
          lt(memories.heatAt, staleCutoff),
          // Touched since the last calc (on-access re-warm advanced last_access
          // but the tier bands weren't reconciled — §06.4 reconciles them here).
          sql`${memories.lastAccessedAt} > ${memories.heatAt}`,
        ),
      ),
    )
    // Hottest tier first (most visible → reconcile first), then oldest heat_at
    // (NULLS FIRST) so the never-computed / most-stale rows go first.
    .orderBy(
      sql`CASE ${memories.tier}
        WHEN 'hot' THEN 0 WHEN 'warm' THEN 1 WHEN 'cool' THEN 2 WHEN 'cold' THEN 3 ELSE 4 END`,
      asc(memories.heatAt),
    )
    .limit(limit);

  return rows.map((r) => ({
    ...r,
    type: r.type as MemoryType,
    tier: r.tier as Tier,
  }));
}

/**
 * Refresh + cache the per-user frequency normaliser (ADR-0003 OQ2), once per user
 * per cycle (a cheap aggregate, not per-row). `user_freq_norm = log(1 +
 * max(access_count))` over the user's active rows, clamped to {@link
 * USER_FREQ_NORM_FLOOR} (= ln2) so a user with all-zero counts never divides heat
 * by zero. Persists it on `users.user_freq_norm` and returns the value to pass
 * into `computeHeat` for that user's rows this cycle.
 */
async function refreshUserFreqNorm(userId: string): Promise<number> {
  const [agg] = await db
    .select({ maxAccess: sql<number>`COALESCE(MAX(${memories.accessCount}), 0)` })
    .from(memories)
    .where(and(eq(memories.userId, userId), eq(memories.status, 'active')));

  const maxAccess = Number(agg?.maxAccess ?? 0);
  const norm = Math.max(USER_FREQ_NORM_FLOOR, Math.log1p(maxAccess));

  await db.update(users).set({ userFreqNorm: norm }).where(eq(users.id, userId));
  return norm;
}

/**
 * Recompute + re-tier one user's stale candidates in ≤{@link RECOMPUTE_BATCH_SIZE}
 * chunks until none remain (or the {@link MAX_CHUNKS_PER_USER} guard trips).
 * Owner-isolated: uses THIS user's cached freq norm for every row. Returns the per-
 * user counts.
 *
 * Exported so nightly consolidation's J3 (§08 decay/re-tier, #200) can invoke the
 * SAME recompute over one user's corpus rather than reimplement it — including the
 * §06.5 hysteresis + dwell gates (automatic drift, never a recall re-warm).
 */
export async function recomputeForUser(
  userId: string,
  now: Date,
): Promise<{ recomputed: number; reTiered: number }> {
  const userFreqNorm = await refreshUserFreqNorm(userId);
  let recomputed = 0;
  let reTiered = 0;

  for (let chunk = 0; chunk < MAX_CHUNKS_PER_USER; chunk++) {
    const candidates = await selectStaleCandidates(userId, now);
    if (candidates.length === 0) break;

    // One transaction per chunk: all ≤500 row updates commit together, so a
    // crash leaves the chunk either fully done or fully pending (still stale).
    await db.transaction(async (tx) => {
      for (const row of candidates) {
        // Δt from last access, or from creation if never accessed (§06.1).
        const anchor = row.lastAccessedAt ?? row.createdAt;
        const lastAccessedMsAgo = Math.max(0, now.getTime() - anchor.getTime());
        // Forgetting GC (§06.7, #134): days past `ttl_at` accelerate decay via
        // `λ_eff = λ · (1 + overdueDays)`. Only when a TTL is set AND we're past it;
        // null TTL (never expires) or not-yet-overdue ⇒ 0 ⇒ unchanged (base) decay.
        // Purely heat MATH — the resulting lower heat demotes the object through the
        // existing #133 hysteresis/dwell path below; nothing here deletes the row.
        const overdueDays =
          row.ttlAt !== null && now.getTime() > row.ttlAt.getTime()
            ? (now.getTime() - row.ttlAt.getTime()) / MS_PER_DAY
            : 0;
        const heat = computeHeat(
          {
            type: row.type,
            lastAccessedMsAgo,
            accessCount: row.accessCount,
            salience: row.salience,
            overdueDays,
          },
          userFreqNorm,
        );
        // Anti-thrash tiering (§06.5, #133): pick the tier via the hysteresis
        // dead-band (only move when heat CLEARS the band), then apply the Phase-1
        // below-COOL floor so a cold/frozen result stays physically in COOL — same
        // floor as before, now composed on top of the bucketer. `bucketWithHysteresis`
        // returns COLD/FROZEN only on a genuine plunge, which `floorTier` lifts back
        // to COOL; a within-band jitter returns `row.tier` unchanged.
        const proposed = bucketWithHysteresis(heat, row.tier);
        const flooredTier =
          proposed === 'cold' || proposed === 'frozen' ? 'cool' : proposed;

        // GATE the actual move on the per-tier dwell (§06.5): even a band-clearing
        // move is suppressed until `tier_changed_at + minDwellMs(tier)` elapses, so
        // an object cannot flap faster than its dwell. A re-eval inside the window
        // is a no-op FOR THE TIER — heat/heat_at below still update every row. The
        // recall path (#131) forces HOT and bypasses this gate entirely.
        const tierChanged =
          flooredTier !== row.tier && dwellElapsed(row.tier, row.tierChangedAt, now);

        await tx
          .update(memories)
          .set({
            heat,
            heatAt: now,
            updatedAt: now,
            // Only stamp tier / tier_changed_at when the band moved AND the dwell
            // has elapsed (§06.5). Unlike #131's forced-HOT re-warm, this re-tiers
            // via the damped bands, so demotions happen here.
            ...(tierChanged ? { tier: flooredTier, tierChangedAt: now } : {}),
          })
          .where(eq(memories.id, row.id));

        recomputed++;
        if (tierChanged) reTiered++;
      }
    });

    // A partial (< batch) chunk means we drained this user's stale set. Advancing
    // heat_at = now above removes every processed row from the next SELECT, so
    // this terminates (and a re-run at the same `now` finds nothing → idempotent).
    if (candidates.length < RECOMPUTE_BATCH_SIZE) break;
  }

  return { recomputed, reTiered };
}

/**
 * Run one recompute cycle across all users that have stale candidates. A global
 * sweep that loops users (fetching each user's stale batch) is fine at this scale
 * (per ADR-0003 the job is per-user; we iterate users here rather than fan out one
 * pg-boss job per user — a documented choice, revisited if user count grows).
 *
 * Hermetic: the caller passes an explicit `now`, so a test can seed old timestamps
 * and assert decay + re-tier against a fixed clock without waiting real time.
 */
export async function runHeatRecompute(
  { now }: { now: Date } = { now: new Date() },
): Promise<HeatRecomputeSummary> {
  // Only users that own at least one stale candidate — never a full user scan.
  const nowIso = now.toISOString();
  const staleCutoff = sql`(
    ${nowIso}::timestamptz - (CASE ${memories.tier}
      WHEN 'hot'  THEN ${env.HEAT_RECOMPUTE_HOT_HOURS} * interval '1 hour'
      WHEN 'warm' THEN ${env.HEAT_RECOMPUTE_WARM_HOURS} * interval '1 hour'
      WHEN 'cool' THEN ${env.HEAT_RECOMPUTE_COOL_DAYS} * interval '1 day'
      ELSE ${env.HEAT_RECOMPUTE_COLD_DAYS} * interval '1 day'
    END)
  )`;
  const staleUsers = await db
    .selectDistinct({ userId: memories.userId })
    .from(memories)
    .where(
      and(
        eq(memories.status, 'active'),
        or(
          isNull(memories.heatAt),
          lt(memories.heatAt, staleCutoff),
          sql`${memories.lastAccessedAt} > ${memories.heatAt}`,
        ),
      ),
    );

  let recomputedCount = 0;
  let reTieredCount = 0;
  for (const { userId } of staleUsers) {
    const { recomputed, reTiered } = await recomputeForUser(userId, now);
    recomputedCount += recomputed;
    reTieredCount += reTiered;
  }

  const summary: HeatRecomputeSummary = {
    now: nowIso,
    usersScanned: staleUsers.length,
    recomputedCount,
    reTieredCount,
  };

  logger.info(
    { ...summary },
    'heat recompute cycle recomputed + re-tiered stale candidates',
  );

  return summary;
}

let bossPromise: Promise<PgBoss> | null = null;

/**
 * Like the purge worker, the recompute job runs on a CRON cadence, which needs
 * pg-boss's scheduling subsystem. The shared encode/reminders instance disables
 * scheduling, so this worker gets its OWN tiny, schedule-enabled pg-boss instance
 * (`max: 1` pool, off the app's DB pool). Started once per process.
 */
async function getHeatRecomputeBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({ connectionString: env.DATABASE_URL, max: 1 });
      boss.on('error', (error: unknown) =>
        logger.error({ err: error }, 'heat-recompute pg-boss error'),
      );
      await boss.start();
      await boss.createQueue(HEAT_RECOMPUTE_QUEUE, QUEUE_OPTIONS);
      return boss;
    })();
  }
  return bossPromise;
}

let workerStarted = false;

/**
 * Register the recompute worker and schedule it on `HEAT_RECOMPUTE_SCHEDULE_CRON`
 * (default: hourly). Idempotent: a second call is a no-op. Called on API boot.
 * Each firing runs {@link runHeatRecompute} at the current time, recomputing +
 * re-tiering every stale candidate across all users.
 */
export async function startHeatRecomputeWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  const boss = await getHeatRecomputeBoss();

  await boss.work(HEAT_RECOMPUTE_QUEUE, async (_jobs: Job[]) => {
    await runHeatRecompute({ now: new Date() });
  });

  await boss.schedule(HEAT_RECOMPUTE_QUEUE, env.HEAT_RECOMPUTE_SCHEDULE_CRON);

  logger.info(
    { cron: env.HEAT_RECOMPUTE_SCHEDULE_CRON },
    'heat-recompute queue worker started',
  );
}

/** Gracefully stop the recompute pg-boss instance (test teardown / shutdown). */
export async function stopHeatRecomputeQueue(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  workerStarted = false;
  await boss
    .stop({ graceful: true, close: true })
    .catch((error: unknown) => logger.warn({ err: error }, 'error stopping heat-recompute pg-boss'));
}
