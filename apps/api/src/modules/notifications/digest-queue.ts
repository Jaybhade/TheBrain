import type { NotificationTrigger } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { getBoss } from '../memory/encode-queue.js';

/**
 * Durable digest SINK (#117, ADR-0004). When the token bucket is empty, the
 * delivery pipeline DIVERTS a non-INTERRUPT push here instead of pushing it now.
 * This is the SIMPLEST durable record the coalescing ticket (#118) can later
 * drain: a pg-boss `digest` queue (no `startAfter`, so the job sits enqueued),
 * reusing the SAME single pg-boss instance as the reminders queue (#9/#114) — no
 * new infrastructure and NO migration (the alternative, a `notifications`
 * status/`digest_pending_at` column, would need one).
 *
 * SCOPE (#117 = divert only): this module only RECORDS overflow. The
 * coalescing / morning-slot (08:30 local) ping that DRAINS this queue into one
 * digest is the NEXT ticket (#118) — deliberately NOT built here. The diverted
 * notification's row is ALSO claimed by the pipeline (deliveredAt null), so the
 * item is never lost even if this enqueue fails.
 */

export const DIGEST_QUEUE = 'digest';

/** The payload #118 will drain: enough to coalesce + deliver one morning ping. */
export interface DigestJob {
  userId: string;
  /** The idempotent delivery key of the diverted notification. */
  deliveryKey: string;
  notificationId: string | null;
  trigger: NotificationTrigger;
  title: string;
  body: string;
  memoryId: string | null;
}

/** Same retry/backoff policy as the reminders queue; enqueue is idempotent. */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

let queueReady: Promise<void> | null = null;

/** Declare the queue once so `send()` can address it (mirrors reminders-queue). */
async function ensureQueue(): Promise<void> {
  if (!queueReady) {
    queueReady = (async () => {
      const boss = await getBoss();
      await boss.createQueue(DIGEST_QUEUE, QUEUE_OPTIONS);
    })();
  }
  return queueReady;
}

/**
 * Enqueue an overflowed notification to the durable digest sink. Keyed on the
 * delivery key (`digest:{deliveryKey}`) so a retried divert collapses to one
 * pending digest item. Errors are logged, never surfaced — the notification row
 * is already claimed, so #118 can still find it even if this enqueue fails.
 *
 * This is the DEFAULT enqueue hook the delivery pipeline uses; the hermetic
 * delivery test injects a fake enqueue instead (no real pg-boss/network).
 */
export function enqueueDigest(job: DigestJob): void {
  void (async () => {
    try {
      await ensureQueue();
      const boss = await getBoss();
      await boss.send(DIGEST_QUEUE, job, { singletonKey: `digest:${job.deliveryKey}` });
      logger.info(
        { userId: job.userId, deliveryKey: job.deliveryKey },
        'notification diverted to digest (token bucket empty)',
      );
    } catch (error) {
      logger.error({ err: error, deliveryKey: job.deliveryKey }, 'failed to enqueue digest');
    }
  })();
}
