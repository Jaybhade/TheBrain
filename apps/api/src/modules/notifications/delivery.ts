import type { NotificationClass, NotificationTrigger } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { armDigestFlush } from './digest-flush-queue.js';
import { enqueueDigest, type DigestJob } from './digest-queue.js';
import { notificationsRepository } from './notifications.repository.js';
import { getPushSender } from './push/index.js';
import { isQuietHours, nextWindowEnd } from './quiet-hours.js';
import { consumeTokenWithLiveConfig } from './token-bucket.js';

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
 * TOKEN-BUCKET BACKPRESSURE (#117, ADR-0004 — the load-bearing anti-spam P0):
 * a non-INTERRUPT push that PASSES the quiet-hours check must also spend a
 * per-user token (`refill ~4/hr, capacity 6`). If a token is available →
 * consume it and deliver as usual. If the bucket is EMPTY → the push is
 * DIVERTED to the durable digest sink (`digest-queue.ts`): the row is still
 * CLAIMED (recorded, `deliveredAt` null, idempotent) but NOT pushed now, and it
 * is enqueued for #118 to drain + coalesce into one morning-slot ping. Overflow
 * returns `{ digested: true }`. INTERRUPT is EXEMPT: it bypasses BOTH quiet
 * hours and the bucket and always delivers. A held item does NOT spend a token
 * (it's re-evaluated at release).
 *
 * SCOPE: quiet-hours holding (#116) + token-bucket divert (#117). The triage
 * scorer that assigns the class (#115), the digest COALESCING / 08:30 ping that
 * drains the sink (#118), and the feedback loop (#120) are downstream tickets
 * and NOT implemented here — the class is threaded through as an INPUT so #115
 * can populate it, and overflow is only RECORDED in the digest sink for #118.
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
  /**
   * True when the token bucket was empty (#117) so the push was DIVERTED to the
   * digest sink — the row was claimed (recorded) but NOT pushed now. Mutually
   * exclusive with `delivered`/`held`.
   */
  digested: boolean;
  /** When held, the window-end instant the release was re-deferred to; else null. */
  releaseAt: Date | null;
  /** The created notification id when delivered or digested, else null. */
  notificationId: string | null;
  /** Device tokens pushed to (0 on a no-op, a hold, or a digest divert). */
  devices: number;
  /**
   * True when delivery was SUPPRESSED because the recipient is a suspended
   * account (#267): nothing is claimed, sent, held, or digested — the push is
   * dropped. Resumes automatically on reactivation (no persisted state here).
   */
  suppressed: boolean;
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
   * Resolve the recipient's account status (#267). A 'suspended' recipient has
   * ALL delivery suppressed (nothing claimed/sent/held/digested). Defaults to the
   * DB accessor; tests inject a fake to drive the suspended case hermetically.
   */
  statusForUser?: (userId: string) => Promise<string>;
  /**
   * Re-defer a held delivery to `releaseAt`. Defaults to the pg-boss
   * hold-release queue (see `reminders-queue.ts`). Keyed idempotently so the
   * release fires once.
   */
  scheduleHeldRelease?: (input: DeliverNotificationInput, releaseAt: Date) => void;
  /**
   * Consume a token from the user's bucket (#117). Returns true if a token was
   * available (deliver), false if empty (divert to digest). Defaults to
   * {@link consumeTokenWithLiveConfig}, which reads the operator-tuned bucket
   * capacity/refill from the runtime config service (#254) so a change lands
   * without a restart. May be sync or async; tests inject a synchronous fake to
   * drive the bucket with a fixed clock and inspect overflow.
   */
  tryConsumeToken?: (userId: string, now: Date) => boolean | Promise<boolean>;
  /**
   * Record an overflowed push in the durable digest sink (#117). Defaults to the
   * pg-boss `digest` queue (see `digest-queue.ts`); tests inject a fake to
   * assert the divert without real pg-boss.
   */
  enqueueDigest?: (job: DigestJob) => void;
  /**
   * Arm the per-user morning-slot digest flush (#118). Called on a divert so a
   * flush at the next 08:30 local is always pending for a user with overflow.
   * Defaults to the pg-boss `digest-flush` queue (see `digest-flush-queue.ts`);
   * the singleton key makes repeated arms in one local morning collapse to one.
   */
  armDigestFlush?: (userId: string, tz: string, now: Date) => void;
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
 * delivered (won the key), was held by quiet hours, was diverted to the digest
 * sink (token bucket empty), or was a duplicate-key no-op.
 */
export async function deliverNotification(
  input: DeliverNotificationInput,
  deps: DeliverDeps = {},
): Promise<DeliverNotificationResult> {
  const now = deps.now ?? new Date();
  const tzForUser = deps.tzForUser ?? ((id: string) => notificationsRepository.tzForUser(id));
  const statusForUser =
    deps.statusForUser ?? ((id: string) => notificationsRepository.statusForUser(id));
  // Default honours the LIVE runtime-config bucket (#254): capacity + refill are
  // read from the config service (short-TTL cached) so an operator change takes
  // effect without a restart. Tests inject a synchronous fake; the result is
  // awaited either way so a sync fake still works.
  const tryConsumeToken = deps.tryConsumeToken ?? consumeTokenWithLiveConfig;
  const enqueueDigestJob = deps.enqueueDigest ?? enqueueDigest;
  const armFlush = deps.armDigestFlush ?? armDigestFlush;

  // Suspended-recipient gate (#267): a suspended account receives NOTHING —
  // BEFORE any claim, quiet-hours hold, or token spend, so the delivery key stays
  // free and nothing is recorded. This covers every class, INTERRUPT included.
  // Delivery resumes automatically on reactivation (no persisted state here).
  if ((await statusForUser(input.userId)) === 'suspended') {
    logger.info(
      { deliveryKey: input.deliveryKey, userId: input.userId },
      'notification suppressed (recipient suspended)',
    );
    return {
      delivered: false,
      held: false,
      digested: false,
      releaseAt: null,
      notificationId: null,
      devices: 0,
      suppressed: true,
    };
  }

  // Non-INTERRUPT gates (#116 quiet hours, then #117 token bucket). INTERRUPT is
  // EXEMPT from BOTH — it falls straight through to claim + push below.
  if (input.notificationClass !== 'INTERRUPT') {
    // Quiet-hours gate (#116). We check BEFORE claiming (and before the bucket)
    // so the delivery key stays free for the release re-fire (no double-send),
    // and a held item does NOT spend a token — it's re-evaluated at release.
    const tz = await tzForUser(input.userId);
    // The default quiet window is operator-tunable at runtime (#254): the DB
    // override wins over ADR-0004's 22→8, cached with a short TTL so a change
    // lands without a restart.
    const { configService } = await import('../../platform/config/config.service.js');
    const quiet = await configService.get('notifications.quietHours.default', now);
    if (isQuietHours(now, tz, quiet)) {
      const releaseAt = nextWindowEnd(now, tz, quiet.endHour);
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
      return {
        delivered: false,
        held: true,
        digested: false,
        releaseAt,
        notificationId: null,
        devices: 0,
        suppressed: false,
      };
    }

    // Token-bucket gate (#117, ADR-0004). Passed quiet hours → try to spend a
    // token. Empty bucket → DIVERT: claim the row (so it's recorded + the key is
    // idempotent) but DON'T push; enqueue it to the durable digest sink for #118
    // to drain + coalesce. A duplicate key here is a no-op (a re-fire already
    // diverted this item), so it doesn't double-enqueue.
    if (!(await tryConsumeToken(input.userId, now))) {
      const claimed = await notificationsRepository.claim({
        userId: input.userId,
        deliveryKey: input.deliveryKey,
        trigger: input.trigger,
        title: input.title,
        body: input.body,
        memoryId: input.memoryId,
        deliverAt: input.deliverAt,
        // Persist the class even on the divert path (#297) so a diverted-to-digest
        // row is attributable per class, not NULL.
        triageClass: input.notificationClass,
      });
      if (!claimed) {
        logger.info(
          { deliveryKey: input.deliveryKey },
          'notification skipped (duplicate delivery key, overflow)',
        );
        return {
          delivered: false,
          held: false,
          digested: false,
          releaseAt: null,
          notificationId: null,
          devices: 0,
          suppressed: false,
        };
      }
      enqueueDigestJob({
        userId: input.userId,
        deliveryKey: input.deliveryKey,
        notificationId: claimed.id,
        trigger: input.trigger,
        title: input.title,
        body: input.body,
        memoryId: input.memoryId,
      });
      // Ensure a morning-slot flush is armed to DRAIN this item (#118). Keyed
      // per user+local-day, so repeated diverts collapse onto one 08:30 flush.
      armFlush(input.userId, tz, now);
      logger.info(
        { deliveryKey: input.deliveryKey, notificationId: claimed.id },
        'notification diverted to digest (token bucket empty)',
      );
      return {
        delivered: false,
        held: false,
        digested: true,
        releaseAt: null,
        notificationId: claimed.id,
        devices: 0,
        suppressed: false,
      };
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
    // Persist the class the delivery gate acted on (#297).
    triageClass: input.notificationClass,
  });

  if (!notification) {
    logger.info({ deliveryKey: input.deliveryKey }, 'notification skipped (duplicate delivery key)');
    return {
      delivered: false,
      held: false,
      digested: false,
      releaseAt: null,
      notificationId: null,
      devices: 0,
      suppressed: false,
    };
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
    digested: false,
    releaseAt: null,
    notificationId: notification.id,
    devices: tokens.length,
    suppressed: false,
  };
}
