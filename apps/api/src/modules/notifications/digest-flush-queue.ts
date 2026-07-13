import { type Job } from 'pg-boss';
import { logger } from '../../shared/logger.js';
import { getBoss } from '../memory/encode-queue.js';
import { coalesceDigest } from './digest.js';
import { DIGEST_QUEUE, type DigestJob } from './digest-queue.js';
import { notificationsRepository } from './notifications.repository.js';
import { getPushSender } from './push/index.js';
import { localDate, nextMorningSlot } from './quiet-hours.js';

/**
 * Digest DRAIN + morning-slot delivery (#118, ADR-0004): "overflow → digest
 * queue, coalesced into one morning-slot (08:30 local) ping." This DRAINS the
 * durable sink #117 fills (`DIGEST_QUEUE`), GROUPS the pending items per user,
 * and delivers ONE coalesced push per user at the next 08:30 local.
 *
 * Mechanism (mirrors `reminders-queue.ts`): a per-user DELAYED pg-boss "digest
 * flush" job on this queue, `startAfter: nextMorningSlot(now, userTz)`, keyed
 * `digest-flush:{userId}:{localDate}` so at most one flush is armed per user per
 * local morning. When a #117 divert enqueues an item, it also ARMS the flush
 * (see `armDigestFlush`); the singleton key makes repeated arms collapse to one.
 *
 * On fire the worker drains THAT user's pending digest items (pg-boss `fetch` +
 * `complete`), coalesces them into one ping, and sends it DIRECTLY — it is the
 * digest, so it must NOT go back through `deliverNotification` (that would
 * re-apply the token bucket / quiet hours and re-divert it). Idempotency: the
 * coalesced ping claims the delivery key `digest:{userId}:{localDate}` (#114)
 * via the same INSERT-on-conflict claim; a re-fired flush that finds the key
 * already claimed sends nothing. The coalesced items' own rows are marked
 * delivered so the admin feed reflects that they went out in the digest.
 */

export const DIGEST_FLUSH_QUEUE = 'digest-flush';

/** The delayed job that, on fire, drains + coalesces + sends one ping for a user. */
interface DigestFlushJob {
  userId: string;
  /** The user's LOCAL date at arm time — pins the idempotent digest key + slot. */
  localDate: string;
}

/** Same retry/backoff policy as the reminders/digest queues; the flush is idempotent. */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/** How many pending digest items one flush drains at most (a very large burst). */
const DRAIN_BATCH_SIZE = 1000;

let queueReady: Promise<void> | null = null;

/** Declare the queue once so `send()`/`work()` can address it (mirrors the others). */
async function ensureQueue(): Promise<void> {
  if (!queueReady) {
    queueReady = (async () => {
      const boss = await getBoss();
      await boss.createQueue(DIGEST_FLUSH_QUEUE, QUEUE_OPTIONS);
    })();
  }
  return queueReady;
}

/**
 * Arm the per-user morning-slot flush. Durable + idempotent: a pg-boss delayed
 * job at `nextMorningSlot(now, tz)`, keyed `digest-flush:{userId}:{localDate}`
 * so every divert in the same local morning collapses onto ONE armed flush. The
 * delivery pipeline calls this whenever it diverts an item to the digest sink
 * (#117), so a flush is always pending for a user with overflow. Errors are
 * logged, never surfaced (the item is already durably in the sink).
 */
export function armDigestFlush(userId: string, tz: string, now: Date = new Date()): void {
  const day = localDate(now, tz);
  const at = nextMorningSlot(now, tz);
  void (async () => {
    try {
      await ensureQueue();
      const boss = await getBoss();
      await boss.send(
        DIGEST_FLUSH_QUEUE,
        { userId, localDate: day } satisfies DigestFlushJob,
        { startAfter: at, singletonKey: `digest-flush:${userId}:${day}` },
      );
      logger.info(
        { userId, localDate: day, at: at.toISOString() },
        'digest flush armed for morning slot',
      );
    } catch (error) {
      logger.error({ err: error, userId }, 'failed to arm digest flush');
    }
  })();
}

/**
 * Injectable seams so the drain/coalesce/send core is hermetically unit-testable
 * without pg-boss, a DB, or the network. All default to the real implementations.
 */
export interface DigestFlushDeps {
  /** Drain (fetch) this user's pending digest items; returns [ids, jobs] to complete. */
  drain?: (userId: string) => Promise<{ ids: string[]; items: DigestJob[] }>;
  /** Complete (ack) the drained pg-boss jobs so they don't re-fire. */
  complete?: (ids: string[]) => Promise<void>;
  /** Claim the idempotent digest delivery key; null on conflict (already sent). */
  claim?: (input: {
    userId: string;
    deliveryKey: string;
    title: string;
    body: string;
    deliverAt: Date;
  }) => Promise<{ id: string } | null>;
  /** Every device token for the user (push targets). */
  tokensForUser?: (userId: string) => Promise<{ token: string }[]>;
  /** Send one push (defaults to the process push sender). */
  send?: (token: string, message: { title: string; body: string }) => Promise<void>;
  /** Mark the coalesced items' rows delivered (and the digest row itself). */
  markDelivered?: (id: string) => Promise<void>;
  /** The instant used for the delivery `deliverAt` (defaults to now). */
  now?: Date;
}

/** The DEFAULT drain: pull this user's pending digest jobs off `DIGEST_QUEUE`. */
async function drainUserDigest(userId: string): Promise<{ ids: string[]; items: DigestJob[] }> {
  const boss = await getBoss();
  // Fetch a large batch; pg-boss moves them to `active`, so a crash before
  // `complete` leaves them to expire back to pending (retry-safe).
  const jobs = (await boss.fetch<DigestJob>(DIGEST_QUEUE, { batchSize: DRAIN_BATCH_SIZE })) ?? [];
  // A flush owns ONLY its user's items. Any OTHER user's jobs pulled into the
  // same batch are left un-completed: pg-boss returns them to `pending` after
  // the fetch visibility window, where that user's own flush picks them up
  // (retry-safe). Diverts are per-user rare, so cross-user batches are uncommon.
  const forUser = jobs.filter((j) => j.data.userId === userId);
  return {
    ids: forUser.map((j) => j.id),
    items: forUser.map((j) => j.data),
  };
}

/**
 * Drain + coalesce + send ONE morning ping for a user. Returns what happened so
 * both the worker and the hermetic test can assert it. Idempotent via the
 * delivery key: a re-fired flush whose key is already claimed sends nothing.
 */
export async function flushUserDigest(
  userId: string,
  day: string,
  deps: DigestFlushDeps = {},
): Promise<{ sent: boolean; count: number }> {
  const now = deps.now ?? new Date();
  const drain = deps.drain ?? drainUserDigest;
  const complete =
    deps.complete ??
    (async (ids: string[]) => {
      if (ids.length === 0) return;
      const boss = await getBoss();
      await boss.complete(DIGEST_QUEUE, ids);
    });
  const claim =
    deps.claim ??
    ((input) =>
      notificationsRepository.claim({
        ...input,
        trigger: 'time',
        memoryId: null,
        // The coalesced morning ping IS the digest, so it persists as DIGEST (#297).
        triageClass: 'DIGEST',
      }));
  const tokensForUser =
    deps.tokensForUser ?? ((id: string) => notificationsRepository.tokensForUser(id));
  const send =
    deps.send ??
    (async (token: string, message: { title: string; body: string }) => {
      await getPushSender().send(token, message);
    });
  const markDelivered =
    deps.markDelivered ?? ((id: string) => notificationsRepository.markDelivered(id));

  const { ids, items } = await drain(userId);
  if (items.length === 0) {
    logger.info({ userId, localDate: day }, 'digest flush fired but no pending items');
    return { sent: false, count: 0 };
  }

  const digest = coalesceDigest(items);

  // Claim the idempotent digest key FIRST — this is the exactly-once guard: a
  // duplicate/re-fired flush for the same user+morning conflicts and sends
  // nothing. Only after we own the key do we ack the drained jobs + push.
  const claimed = await claim({
    userId,
    deliveryKey: `digest:${userId}:${day}`,
    title: digest.title,
    body: digest.body,
    deliverAt: now,
  });

  // Ack the drained sink jobs regardless of who won the key — the winner sent
  // them; a loser means another flush already sent this morning's digest, so
  // these items are covered and must not linger pending.
  await complete(ids);

  if (!claimed) {
    logger.info(
      { userId, localDate: day, count: digest.count },
      'digest flush skipped (already sent this morning — duplicate key)',
    );
    return { sent: false, count: digest.count };
  }

  // Send the coalesced ping DIRECTLY — it IS the digest, so it does NOT route
  // back through `deliverNotification` (no re-bucketing / re-quiet-hours).
  const tokens = await tokensForUser(userId);
  for (const { token } of tokens) {
    await send(token, { title: digest.title, body: digest.body });
  }

  // Mark the digest row + each coalesced item's row delivered (went out here).
  await markDelivered(claimed.id);
  for (const item of items) {
    if (item.notificationId) await markDelivered(item.notificationId);
  }

  logger.info(
    { userId, localDate: day, count: digest.count, devices: tokens.length },
    'digest flushed — one coalesced morning ping sent',
  );
  return { sent: true, count: digest.count };
}

let workerStarted = false;

/**
 * Register the digest-flush worker against the shared pg-boss instance so this
 * process drains + delivers due morning digests. Idempotent: a second call is a
 * no-op. Called on API boot and in the test global-setup (alongside the
 * reminders worker).
 */
export async function startDigestWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  await ensureQueue();
  // The digest SINK queue must also exist so `fetch`/`complete` can address it
  // even if no divert has declared it yet in this process.
  const boss = await getBoss();
  await boss.createQueue(DIGEST_QUEUE, QUEUE_OPTIONS);

  await boss.work<DigestFlushJob>(
    DIGEST_FLUSH_QUEUE,
    async (jobs: Job<DigestFlushJob>[]) => {
      for (const job of jobs) {
        await flushUserDigest(job.data.userId, job.data.localDate);
      }
    },
  );

  logger.info('digest flush queue worker started');
}
