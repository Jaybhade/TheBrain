import type { NotificationTrigger } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { notificationsRepository } from './notifications.repository.js';
import { getPushSender } from './push/index.js';

/**
 * The unified delivery pipeline (#114, ADR-0004). EVERY notification push flows
 * through this one function, keyed by an idempotent `deliveryKey`
 * (`notify:{object_id}:{lead_index}`). It replaces the inline create+send loop
 * that lived in `reminders-queue.ts`.
 *
 * Ownership is decided by the INSERT, not a check-then-send: `claim()` does an
 * INSERT … ON CONFLICT (delivery_key) DO NOTHING … RETURNING. If THIS call
 * inserted the row it owns the key — it sends to every device token and marks
 * the row delivered. If it hit the conflict (a duplicate key — a pg-boss retry
 * or a multi-lead re-fire) it is a NO-OP that sends nothing. This makes
 * "duplicate key → no-op" robust under concurrent retries.
 *
 * SCOPE (#114): this is the pipeline foundation only — claim + send + mark.
 * Triage scoring, quiet-hours/circadian holding, token-bucket backpressure,
 * digest coalescing, and the feedback loop are the downstream tickets
 * #115/#116/#117 this issue blocks, and are deliberately NOT implemented here.
 */

export interface DeliverNotificationInput {
  userId: string;
  /** Idempotent key, e.g. `deliveryKey(memoryId, 0)`. A duplicate is a no-op. */
  deliveryKey: string;
  trigger: NotificationTrigger;
  title: string;
  body: string;
  memoryId: string | null;
  deliverAt: Date;
}

export interface DeliverNotificationResult {
  /** True when THIS call owned the key and sent; false on a duplicate-key no-op. */
  delivered: boolean;
  /** The created notification id when delivered, else null. */
  notificationId: string | null;
  /** Device tokens pushed to (0 on a no-op). */
  devices: number;
}

/**
 * Route one notification push through the pipeline. Returns whether this call
 * delivered (won the key) or was a duplicate-key no-op.
 */
export async function deliverNotification(
  input: DeliverNotificationInput,
): Promise<DeliverNotificationResult> {
  // Claim the key: the INSERT decides ownership. A conflict means another
  // fire already owns this delivery — nothing to send.
  const notification = await notificationsRepository.claim({
    userId: input.userId,
    deliveryKey: input.deliveryKey,
    trigger: input.trigger,
    title: input.title,
    body: input.body,
    memoryId: input.memoryId,
    deliverAt: input.deliverAt,
  });

  if (!notification) {
    logger.info({ deliveryKey: input.deliveryKey }, 'notification skipped (duplicate delivery key)');
    return { delivered: false, notificationId: null, devices: 0 };
  }

  // Fresh claim → deliver to every registered device. The FakePushSender
  // (default) just records the send so tests/CI assert delivery without a
  // device/network.
  const sender = getPushSender();
  const tokens = await notificationsRepository.tokensForUser(input.userId);
  for (const { token } of tokens) {
    await sender.send(token, {
      title: input.title,
      body: input.body,
      data: { memoryId: input.memoryId, notificationId: notification.id },
    });
  }

  await notificationsRepository.markDelivered(notification.id);

  logger.info(
    { deliveryKey: input.deliveryKey, notificationId: notification.id, devices: tokens.length },
    'notification delivered',
  );
  return { delivered: true, notificationId: notification.id, devices: tokens.length };
}
