import type { NotificationClass, NotificationTrigger } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { notificationsRepository } from './notifications.repository.js';
import { getPushSender } from './push/index.js';
import { isQuietHours, nextWindowEnd } from './quiet-hours.js';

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
 * QUIET HOURS (#116, ADR-0004): before claiming, if the notification's triage
 * CLASS is non-INTERRUPT AND the user's LOCAL time is inside the quiet window,
 * the push is HELD — it does NOT claim the key or send, and is re-deferred to
 * the window end via the pg-boss delayed-job mechanism (reused from
 * `reminders-queue.ts`). Because the hold happens BEFORE the claim, the
 * idempotent delivery key stays free, so the release re-fire delivers exactly
 * once. INTERRUPT (and any push outside quiet hours) delivers immediately.
 *
 * SCOPE: quiet-hours holding only. The triage scorer that assigns the class
 * (#115), token-bucket backpressure (#117), digest coalescing (#118), and the
 * feedback loop (#120) are downstream tickets and NOT implemented here — the
 * class is threaded through as an INPUT so #115 can populate it.
 */

export interface DeliverNotificationInput {
  userId: string;
  /** Idempotent key, e.g. `deliveryKey(memoryId, 0)`. A duplicate is a no-op. */
  deliveryKey: string;
  trigger: NotificationTrigger;
  /**
   * Triage class (#115 assigns it; ADR-0004). Quiet-hours holds every
   * non-INTERRUPT class. The reminder fire path defaults to 'TIMELY' for now
   * (see `reminders-queue.ts`) until the triage scorer lands.
   */
  notificationClass: NotificationClass;
  title: string;
  body: string;
  memoryId: string | null;
  deliverAt: Date;
}

export interface DeliverNotificationResult {
  /** True when THIS call owned the key and sent; false on a duplicate-key no-op. */
  delivered: boolean;
  /** True when the push was HELD by quiet hours (re-deferred, not sent). */
  held: boolean;
  /** When held, the window-end instant the release was re-deferred to; else null. */
  releaseAt: Date | null;
  /** The created notification id when delivered, else null. */
  notificationId: string | null;
  /** Device tokens pushed to (0 on a no-op or a hold). */
  devices: number;
}

/**
 * Injectable dependencies so the gate is hermetic in tests: a fixed clock
 * (`now`), the user's tz resolver, and the re-defer scheduler. All default to
 * the real implementations (DB tz + the pg-boss hold-release queue).
 */
export interface DeliverDeps {
  /** The current instant. Injected in tests to fix the clock. */
  now?: Date;
  /** Resolve the user's IANA tz (defaults to the DB accessor). */
  tzForUser?: (userId: string) => Promise<string>;
  /**
   * Re-defer a held delivery to `releaseAt`. Defaults to the pg-boss
   * hold-release queue (see `reminders-queue.ts`). Keyed idempotently so the
   * release fires once.
   */
  scheduleHeldRelease?: (input: DeliverNotificationInput, releaseAt: Date) => void;
}

/**
 * The default re-defer hook. `reminders-queue.ts` sets this on boot so a held
 * delivery is re-armed as a pg-boss delayed job at the window end, without
 * `delivery.ts` importing the queue (which imports delivery — this breaks the
 * cycle). If unset (e.g. a pure unit test), a hold logs and no-ops the re-defer.
 */
let defaultScheduleHeldRelease:
  | ((input: DeliverNotificationInput, releaseAt: Date) => void)
  | null = null;

export function setHeldReleaseScheduler(
  fn: (input: DeliverNotificationInput, releaseAt: Date) => void,
): void {
  defaultScheduleHeldRelease = fn;
}

/**
 * Route one notification push through the pipeline. Returns whether this call
 * delivered (won the key), was held by quiet hours, or was a duplicate-key
 * no-op.
 */
export async function deliverNotification(
  input: DeliverNotificationInput,
  deps: DeliverDeps = {},
): Promise<DeliverNotificationResult> {
  const now = deps.now ?? new Date();
  const tzForUser = deps.tzForUser ?? ((id: string) => notificationsRepository.tzForUser(id));

  // Quiet-hours gate (#116). Only non-INTERRUPT classes are held; INTERRUPT is
  // exempt and always delivers immediately. We check BEFORE claiming so the
  // delivery key stays free for the release re-fire (no double-send).
  if (input.notificationClass !== 'INTERRUPT') {
    const tz = await tzForUser(input.userId);
    if (isQuietHours(now, tz)) {
      const releaseAt = nextWindowEnd(now, tz);
      const schedule = deps.scheduleHeldRelease ?? defaultScheduleHeldRelease;
      if (schedule) {
        schedule(input, releaseAt);
      } else {
        logger.warn(
          { deliveryKey: input.deliveryKey },
          'notification held in quiet hours but no release scheduler is set',
        );
      }
      logger.info(
        { deliveryKey: input.deliveryKey, tz, releaseAt: releaseAt.toISOString() },
        'notification held (quiet hours) — re-deferred to window end',
      );
      return { delivered: false, held: true, releaseAt, notificationId: null, devices: 0 };
    }
  }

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
    return { delivered: false, held: false, releaseAt: null, notificationId: null, devices: 0 };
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
  return {
    delivered: true,
    held: false,
    releaseAt: null,
    notificationId: notification.id,
    devices: tokens.length,
  };
}
