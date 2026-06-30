import { type Job } from 'pg-boss';
import type { ProspectiveAttrs } from '@thebrain/types';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { getBoss } from '../memory/encode-queue.js';
import { memoryRepository } from '../memory/memory.repository.js';
import { deliverNotification } from './delivery.js';
import { deliveryKey } from './delivery-key.js';

/**
 * Durable reminders queue (#9). Reuses the single pg-boss instance from the
 * encode queue (#49) — same Postgres-backed durability, so a scheduled reminder
 * survives a process restart/crash. The "one dumb rule": when a prospective
 * memory is armed at capture/encode time, we enqueue a DELAYED job here with
 * `startAfter: deliverAt`; pg-boss holds it in Postgres until due, then the
 * worker creates a Notification row and sends the push.
 *
 * No triage/budget/quiet-hours/recurrence (that's Phase 1 / #18) — fire once.
 */

export const REMINDERS_QUEUE = 'reminders';

interface ReminderJob {
  memoryId: string;
  userId: string;
}

/** Same retry/backoff policy as the encode queues; the fire work is idempotent. */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

function pollingIntervalSeconds(): number {
  return env.REMINDER_POLL_INTERVAL_SECONDS;
}

let queueReady: Promise<void> | null = null;

/** Declare the queue once so `send()`/`work()` can address it. */
async function ensureQueue(): Promise<void> {
  if (!queueReady) {
    queueReady = (async () => {
      const boss = await getBoss();
      await boss.createQueue(REMINDERS_QUEUE, QUEUE_OPTIONS);
    })();
  }
  return queueReady;
}

/**
 * Schedule a reminder to fire at `deliverAt`. Durable: pg-boss persists the
 * delayed job in Postgres, so it survives a restart and fires when due. Keyed on
 * `memoryId` so a duplicate enqueue (e.g. a retried encode) collapses to one.
 * Errors are logged, never surfaced to the (already-responded) caller.
 */
export function scheduleReminder(memoryId: string, userId: string, deliverAt: Date): void {
  void (async () => {
    try {
      await ensureQueue();
      const boss = await getBoss();
      await boss.send(
        REMINDERS_QUEUE,
        { memoryId, userId } satisfies ReminderJob,
        { startAfter: deliverAt, singletonKey: memoryId },
      );
      logger.info({ memoryId, deliverAt: deliverAt.toISOString() }, 'reminder scheduled');
    } catch (error) {
      logger.error({ err: error, memoryId }, 'failed to schedule reminder');
    }
  })();
}

/**
 * The fire work: route the reminder push through the unified delivery pipeline
 * (#114, ADR-0004), keyed `notify:{memoryId}:0` (lead 0 — the single fire today;
 * the key shape already supports the multi-lead ramp for #115). The pipeline's
 * INSERT-on-conflict on that key is the persistent dedup, so a pg-boss retry is
 * a no-op that sends nothing. We still flip the memory's prospective fireState →
 * 'fired' once delivered.
 */
async function runReminder(memoryId: string, userId: string): Promise<void> {
  const memory = await memoryRepository.findById(userId, memoryId);
  if (!memory) return; // tombstoned/gone before the reminder fired — nothing to do.

  const attrs = memory.typeAttrs as Partial<ProspectiveAttrs>;
  // Already fired (or cancelled) → don't fire again (retry/duplicate guard).
  if (memory.type !== 'prospective' || attrs.fireState !== 'armed') return;

  const title = 'Reminder';
  // The captured text is the reminder body — that's the whole "dumb rule".
  const body = memory.text;

  const result = await deliverNotification({
    userId,
    deliveryKey: deliveryKey(memoryId, 0),
    trigger: 'time',
    title,
    body,
    memoryId,
    deliverAt: memory.ttlAt ? new Date(memory.ttlAt) : new Date(),
  });

  // Flip the trigger state so a retry/duplicate is a no-op.
  await memoryRepository.setTypeAttrs(memoryId, { ...attrs, fireState: 'fired' });

  logger.info(
    { memoryId, notificationId: result.notificationId, devices: result.devices, delivered: result.delivered },
    'reminder fired',
  );
}

let workerStarted = false;

/**
 * Register the reminders worker against the shared pg-boss instance so this
 * process delivers due reminders. Idempotent: a second call is a no-op. Called
 * on API boot and in the test global-setup (alongside the encode worker).
 */
export async function startRemindersWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  await ensureQueue();
  const boss = await getBoss();

  await boss.work<ReminderJob>(
    REMINDERS_QUEUE,
    { pollingIntervalSeconds: pollingIntervalSeconds() },
    async (jobs: Job<ReminderJob>[]) => {
      for (const job of jobs) {
        await runReminder(job.data.memoryId, job.data.userId);
      }
    },
  );

  logger.info('reminders queue worker started');
}
