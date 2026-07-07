import { PgBoss, type Job } from 'pg-boss';
import { and, asc, eq, lt } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { memories } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { CURRENT_ENCODER_VERSION } from './encoder-version.js';
import { runEncode } from './encode-queue.js';

/**
 * Versioned re-encode backfill (#103, §04). When a classifier/summary/extraction
 * improvement ships, `CURRENT_ENCODER_VERSION` is bumped ahead of the corpus. This
 * job finds every row still stamped with an OLDER encoder (`encoder_version <
 * CURRENT_ENCODER_VERSION`) and re-runs the encode pipeline over it, so a shipped
 * improvement propagates across the EXISTING corpus without a manual migration of
 * derived fields.
 *
 * REVERSIBLE, never destructive (§2.3): re-encode goes through the SAME
 * {@link runEncode} the capture path uses — its stages APPEND to
 * `provenance.history` (summary/classify bumps `version` + adds an entry) and
 * OVERWRITE only the derived columns (summary/embedding/entities/tags/score). It
 * never deletes prior history and never touches `rawText`, so v1's trail survives
 * every re-encode. `markEncoded` then advances the row's `encoder_version` to
 * CURRENT, so it drops out of the stale set (the run is idempotent + terminates).
 *
 * SELECTIVE (AC): the candidate SELECT reads ONLY `encoder_version < current`
 * rows — a row already at the current version is never touched. After a run every
 * row is at CURRENT, so an immediate re-run selects nothing (no churn).
 *
 * OWNER-SCOPED re-encode (§2.1): candidates carry their `user_id`, and re-encode
 * calls `runEncode(memoryId, userId)`, whose row read is owner-scoped
 * (`findById(userId, memoryId)`) — the backfill never re-encodes a row through an
 * unscoped by-id lookup.
 *
 * Mirrors {@link ./heat-recompute-queue.ts}: an exported, hermetically-testable
 * {@link runEncoderBackfill}({ now }) with an injectable clock, plus
 * {@link startEncoderBackfillWorker} that schedules it on pg-boss. Both off-box
 * encode stages remain privacy-fenced (#112) — the fence lives inside `runEncode`.
 */

export const ENCODER_BACKFILL_QUEUE = 'encoder-backfill';

/** Same retry/backoff policy as the purge/heat-recompute queues; the job is idempotent. */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/**
 * A hard ceiling on chunks processed per run — a guard against a pathological
 * backlog (or a bug) turning one firing into an unbounded loop. At
 * `ENCODER_BACKFILL_BATCH_SIZE` × this, a single cycle re-encodes a large corpus;
 * anything beyond waits for the next scheduled firing (still resumable — leftover
 * stale rows stay `encoder_version < current`).
 */
const MAX_CHUNKS_PER_RUN = 10_000;

/** A structured audit record of one backfill cycle. */
export interface EncoderBackfillSummary {
  /** The instant the cycle used as `now` (stamped for observability). */
  now: string;
  /** The encoder version every re-encoded row was advanced TO. */
  targetVersion: number;
  /** How many stale rows were re-encoded this cycle. */
  reencodedCount: number;
}

/**
 * Select up to `limit` stale candidates: active rows whose `encoder_version` is
 * strictly below `targetVersion`, oldest-encoder-first (so the most out-of-date
 * rows are reconciled first), owner id included so re-encode stays owner-scoped
 * (#110). Exported so a test can assert the batch is bounded and current-version
 * rows are never selected. Never a full-corpus scan of already-current rows.
 */
export async function selectStaleByEncoderVersion(
  targetVersion: number,
  limit: number,
): Promise<Array<{ id: string; userId: string }>> {
  return db
    .select({ id: memories.id, userId: memories.userId })
    .from(memories)
    .where(
      and(eq(memories.status, 'active'), lt(memories.encoderVersion, targetVersion)),
    )
    .orderBy(asc(memories.encoderVersion), asc(memories.createdAt))
    .limit(limit);
}

/**
 * Run one backfill cycle: re-encode every active row still below
 * `CURRENT_ENCODER_VERSION`, in bounded chunks, until none remain (or the
 * {@link MAX_CHUNKS_PER_RUN} guard trips). Each re-encode goes through
 * {@link runEncode}, which re-runs the pipeline and (via `markEncoded`) advances
 * the row's `encoder_version` to CURRENT — so processed rows drop out of the next
 * SELECT and the loop terminates. A crash mid-run just leaves the unprocessed
 * rows still stale, so the next firing resumes from there.
 *
 * Hermetic: the caller passes an explicit `now` (stamped in the summary), so a
 * test can assert selective re-encode against a fixed clock. All providers are the
 * deterministic fakes in tests (no network).
 */
export async function runEncoderBackfill(
  { now }: { now: Date } = { now: new Date() },
): Promise<EncoderBackfillSummary> {
  const targetVersion = CURRENT_ENCODER_VERSION;
  const batchSize = env.ENCODER_BACKFILL_BATCH_SIZE;
  let reencodedCount = 0;

  for (let chunk = 0; chunk < MAX_CHUNKS_PER_RUN; chunk++) {
    const candidates = await selectStaleByEncoderVersion(targetVersion, batchSize);
    if (candidates.length === 0) break;

    for (const { id, userId } of candidates) {
      // Re-run the SAME encode pipeline the capture path uses (owner-scoped read
      // inside). Its stages append to provenance.history + overwrite derived
      // columns; `markEncoded` advances encoder_version to CURRENT. Never throws
      // for a tombstoned/gone row (runEncode no-ops on a missing row).
      await runEncode(id, userId);
      reencodedCount++;
    }

    // A partial (< batch) chunk means the stale set is drained. Advancing
    // encoder_version = current above removes every processed row from the next
    // SELECT, so this terminates (and a re-run at the same version finds nothing).
    if (candidates.length < batchSize) break;
  }

  const summary: EncoderBackfillSummary = {
    now: now.toISOString(),
    targetVersion,
    reencodedCount,
  };
  logger.info({ ...summary }, 'encoder backfill cycle re-encoded stale rows (#103)');
  return summary;
}

let bossPromise: Promise<PgBoss> | null = null;

/**
 * Like the purge/heat-recompute workers, this job runs on a CRON cadence, which
 * needs pg-boss's scheduling subsystem. The shared encode instance disables
 * scheduling, so this worker gets its OWN tiny, schedule-enabled pg-boss instance
 * (`max: 1` pool, off the app's DB pool). Started once per process.
 */
async function getEncoderBackfillBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({ connectionString: env.DATABASE_URL, max: 1 });
      boss.on('error', (error: unknown) =>
        logger.error({ err: error }, 'encoder-backfill pg-boss error'),
      );
      await boss.start();
      await boss.createQueue(ENCODER_BACKFILL_QUEUE, QUEUE_OPTIONS);
      return boss;
    })();
  }
  return bossPromise;
}

let workerStarted = false;

/**
 * Register the backfill worker and schedule it on `ENCODER_BACKFILL_SCHEDULE_CRON`
 * (default: hourly). Idempotent: a second call is a no-op. Called on API boot.
 * Each firing runs {@link runEncoderBackfill} at the current time, re-encoding
 * every stale row. A firing with no stale rows is a cheap no-op SELECT.
 */
export async function startEncoderBackfillWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  const boss = await getEncoderBackfillBoss();

  await boss.work(ENCODER_BACKFILL_QUEUE, async (_jobs: Job[]) => {
    await runEncoderBackfill({ now: new Date() });
  });

  await boss.schedule(ENCODER_BACKFILL_QUEUE, env.ENCODER_BACKFILL_SCHEDULE_CRON);

  logger.info(
    { cron: env.ENCODER_BACKFILL_SCHEDULE_CRON },
    'encoder-backfill queue worker started',
  );
}

/** Gracefully stop the backfill pg-boss instance (test teardown / shutdown). */
export async function stopEncoderBackfillQueue(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  workerStarted = false;
  await boss
    .stop({ graceful: true, close: true })
    .catch((error: unknown) => logger.warn({ err: error }, 'error stopping encoder-backfill pg-boss'));
}
