import { PgBoss, type Job } from 'pg-boss';
import { and, eq, lt } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { conversations, memories, recallCoactivation } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';

/**
 * Audited purge job (#111, ADR-0003). Soft-delete makes a user delete a
 * reversible `tombstoned` flip (memory.service `deleteMemory`); the source row
 * is retained. This durable pg-boss job is the ONLY path that may HARD-delete a
 * memory, and only after the retention window — never from the request path.
 *
 * "Audited" means every run logs the count + ids it removed and returns a
 * structured {@link PurgeSummary}, so a permanent deletion is always traceable.
 *
 * The selection (which tombstones are past-retention) is exposed as the pure,
 * testable {@link runPurge} so a hermetic test can pass a fixed `now` and a
 * short `retentionDays` to probe the boundary without waiting real time.
 */

export const PURGE_QUEUE = 'purge';

/** Same retry/backoff policy as the encode/reminders queues; purge is idempotent. */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/** A structured audit record of one purge run. */
export interface PurgeSummary {
  /** The cutoff: tombstones with `deleted_at` strictly older than this were removed. */
  cutoff: string;
  /** Retention window applied, in days. */
  retentionDays: number;
  /** How many rows were hard-deleted. */
  purgedCount: number;
  /** The ids that were hard-deleted (the audit trail). */
  purgedIds: string[];
  /** How many recall co-activation rows were TTL'd out (§08.8, #259). */
  purgedCoactivationCount: number;
  /** How many tombstoned conversations were hard-deleted past-retention (#265). */
  purgedConversationCount: number;
}

/**
 * Compute the retention cutoff: tombstones deleted strictly before this instant
 * are eligible for permanent removal. Pure helper so the boundary is testable.
 */
export function retentionCutoff(now: Date, retentionDays: number): Date {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}

/**
 * Hard-delete every memory that is `tombstoned` AND whose `deleted_at` is older
 * than the retention window measured from `now`. This is the only hard `DELETE`
 * on the source in the codebase. Active rows and fresh (within-window)
 * tombstones are never touched. Returns an audited {@link PurgeSummary}.
 *
 * Pure-ish and hermetic: callers pass an explicit `now` and `retentionDays`, so
 * a test can target the boundary with a fixed clock rather than real time.
 */
export async function runPurge(
  { now, retentionDays }: { now: Date; retentionDays: number } = {
    now: new Date(),
    retentionDays: env.PURGE_RETENTION_DAYS,
  },
): Promise<PurgeSummary> {
  const cutoff = retentionCutoff(now, retentionDays);

  // Single audited statement: delete the eligible tombstones and RETURN their
  // ids so the run is traceable. `deleted_at < cutoff` is strict, so a tombstone
  // exactly at the boundary is retained until it is strictly past it.
  const removed = await db
    .delete(memories)
    .where(and(eq(memories.status, 'tombstoned'), lt(memories.deletedAt, cutoff)))
    .returning({ id: memories.id });

  const purgedIds = removed.map((r) => r.id);

  // §08.8 co-activation log (#259) is TTL'd by the same retention window, keyed on
  // `asked_at` (the rows reference tombstonable memories with NO FK cascade, so
  // they must be swept independently). Same strict `< cutoff` boundary.
  const removedCoactivation = await db
    .delete(recallCoactivation)
    .where(lt(recallCoactivation.askedAt, cutoff))
    .returning({ id: recallCoactivation.id });

  // Persisted conversations (#265, §05.9) follow the same soft-delete → audited
  // hard-delete lifecycle as memories: a tombstoned thread past-retention is
  // hard-deleted here (its turns cascade via the FK). Same strict `< cutoff`.
  const removedConversations = await db
    .delete(conversations)
    .where(and(eq(conversations.status, 'tombstoned'), lt(conversations.deletedAt, cutoff)))
    .returning({ id: conversations.id });

  const summary: PurgeSummary = {
    cutoff: cutoff.toISOString(),
    retentionDays,
    purgedCount: purgedIds.length,
    purgedIds,
    purgedCoactivationCount: removedCoactivation.length,
    purgedConversationCount: removedConversations.length,
  };

  // Audit log: count + ids of every permanently removed memory.
  logger.info(
    {
      purgedCount: summary.purgedCount,
      purgedIds,
      purgedCoactivationCount: summary.purgedCoactivationCount,
      purgedConversationCount: summary.purgedConversationCount,
      cutoff: summary.cutoff,
      retentionDays,
    },
    'purge job hard-deleted past-retention tombstones',
  );

  return summary;
}

let bossPromise: Promise<PgBoss> | null = null;

/**
 * The purge job runs on a daily CRON cadence, which needs pg-boss's scheduling
 * subsystem. The shared encode/reminders instance disables scheduling (to cut
 * idle DB chatter on its hot pool), so the purge worker gets its OWN tiny,
 * schedule-enabled pg-boss instance. It self-manages the same `pgboss` schema;
 * a small `max: 1` pool keeps it off the app's DB pool. Started once per process.
 */
async function getPurgeBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({ connectionString: env.DATABASE_URL, max: 1 });
      boss.on('error', (error: unknown) => logger.error({ err: error }, 'purge pg-boss error'));
      await boss.start();
      await boss.createQueue(PURGE_QUEUE, QUEUE_OPTIONS);
      return boss;
    })();
  }
  return bossPromise;
}

let workerStarted = false;

/**
 * Register the purge worker and schedule it on `PURGE_SCHEDULE_CRON` (default:
 * daily 03:00). Idempotent: a second call is a no-op. Called on API boot. Each
 * scheduled firing runs {@link runPurge} with the configured retention window
 * and the current time, hard-deleting past-retention tombstones (audited).
 */
export async function startPurgeWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  const boss = await getPurgeBoss();

  await boss.work(PURGE_QUEUE, async (_jobs: Job[]) => {
    await runPurge({ now: new Date(), retentionDays: env.PURGE_RETENTION_DAYS });
  });

  // pg-boss cron scheduling enqueues a job onto PURGE_QUEUE on the cron cadence.
  await boss.schedule(PURGE_QUEUE, env.PURGE_SCHEDULE_CRON);

  logger.info({ cron: env.PURGE_SCHEDULE_CRON }, 'purge queue worker started');
}

/** Gracefully stop the purge pg-boss instance (test teardown / shutdown). */
export async function stopPurgeQueue(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  workerStarted = false;
  await boss
    .stop({ graceful: true, close: true })
    .catch((error: unknown) => logger.warn({ err: error }, 'error stopping purge pg-boss'));
}
