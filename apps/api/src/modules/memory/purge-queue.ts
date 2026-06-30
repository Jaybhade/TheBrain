import { type Job } from 'pg-boss';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { getBoss } from './encode-queue.js';
import { memoryRepository } from './memory.repository.js';

/**
 * Audited purge queue (#111, §11/§12 "never hard-delete"). Soft-delete keeps a
 * tombstoned row around so a delete is reversible and auditable; this is the
 * ONLY path that may physically remove a row, and it runs off the request path
 * on a durable pg-boss schedule — never from a user request.
 *
 * Reuses the single pg-boss instance from the encode queue (#49). There is no
 * cron scheduler (pg-boss `schedule` is disabled to cut idle chatter), so the
 * sweep self-reschedules: each run enqueues the next one `PURGE_INTERVAL_SECONDS`
 * later via `startAfter`, keyed so duplicate enqueues collapse to one pending
 * job. The worker only ever removes tombstones older than the retention window;
 * active rows and not-yet-expired tombstones are untouched.
 */

export const PURGE_QUEUE = 'purge';

/** One pending sweep at a time — a fixed key so re-enqueues collapse. */
const PURGE_SINGLETON_KEY = 'purge-sweep';

const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/** Retention window in milliseconds (tombstone age before it may be purged). */
function retentionMs(): number {
  return env.PURGE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
}

let queueReady: Promise<void> | null = null;

/** Declare the queue once so `send()`/`work()` can address it. */
async function ensureQueue(): Promise<void> {
  if (!queueReady) {
    queueReady = (async () => {
      const boss = await getBoss();
      await boss.createQueue(PURGE_QUEUE, QUEUE_OPTIONS);
    })();
  }
  return queueReady;
}

/**
 * Run one purge sweep: hard-delete every tombstone whose `deletedAt` is older
 * than the retention window (`now − PURGE_RETENTION_DAYS`). Returns the purged
 * ids and writes a single audit log line (count + ids) — the audit trail for an
 * irreversible delete. `now` is injectable so the hermetic test can drive the
 * retention boundary deterministically without sleeping.
 */
export async function runPurge(now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - retentionMs());
  const purgedIds = await memoryRepository.purgeTombstonedBefore(cutoff);
  logger.info(
    {
      event: 'memory.purge',
      cutoff: cutoff.toISOString(),
      retentionDays: env.PURGE_RETENTION_DAYS,
      purgedCount: purgedIds.length,
      purgedIds,
    },
    `purged ${purgedIds.length} tombstoned memories past retention`,
  );
  return purgedIds;
}

/** Enqueue the next sweep `PURGE_INTERVAL_SECONDS` from now (durable, deduped). */
async function scheduleNextSweep(): Promise<void> {
  const boss = await getBoss();
  const startAfter = new Date(Date.now() + env.PURGE_INTERVAL_SECONDS * 1000);
  await boss.send(PURGE_QUEUE, {}, { startAfter, singletonKey: PURGE_SINGLETON_KEY });
}

let workerStarted = false;

/**
 * Register the purge worker against the shared pg-boss instance and kick off the
 * recurring sweep. Idempotent: a second call is a no-op. Called on API boot. The
 * worker runs the sweep, then enqueues the next one — a self-perpetuating cadence
 * that survives restarts (the delayed job lives in Postgres).
 */
export async function startPurgeWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  await ensureQueue();
  const boss = await getBoss();

  await boss.work<Record<string, never>>(
    PURGE_QUEUE,
    { pollingIntervalSeconds: Math.min(env.PURGE_INTERVAL_SECONDS, 60) },
    async (jobs: Job<Record<string, never>>[]) => {
      for (const _job of jobs) {
        try {
          await runPurge();
        } finally {
          // Always re-arm the next sweep, even if this one threw — a transient
          // DB error must not stop the cadence permanently.
          await scheduleNextSweep();
        }
      }
    },
  );

  // Kick off the first sweep shortly after boot (not on the request path).
  await scheduleNextSweep();

  logger.info('purge queue worker started');
}
