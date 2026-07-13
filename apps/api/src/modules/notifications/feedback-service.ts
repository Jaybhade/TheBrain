import { computeHeat, tierForHeat } from '@thebrain/core';
import type { Notification, NotificationFeedbackOutcome } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { memoryRepository } from '../memory/memory.repository.js';
import { armDigestFlush } from './digest-flush-queue.js';
import { enqueueDigest, type DigestJob } from './digest-queue.js';
import { notificationsRepository } from './notifications.repository.js';
import { type FeedbackOutcome, applySalienceDelta, reduceTopicFeedback } from './feedback.js';

/**
 * Map an in-app feed rating (#258) onto the #120 loop's signal: `glad`/`engaged`
 * are positive (ENGAGED), `not-useful` is negative (DISMISSED), `snoozed` is its
 * own neutral/positive re-defer (SNOOZED — never grows the dismissal streak,
 * §07.7 #300). `glad` additionally persists as the #204 exit-gate rating event on
 * the notification row itself (see {@link recordNotificationFeedback}).
 */
export function loopOutcomeFor(outcome: NotificationFeedbackOutcome): FeedbackOutcome {
  if (outcome === 'not-useful') return 'dismissed';
  if (outcome === 'snoozed') return 'snoozed';
  return 'engaged';
}

/**
 * Injectable seams for the snooze re-defer so the feedback service is hermetic in
 * tests (frozen clock + fake sink/flush, no real pg-boss). All default to the real
 * implementations — the same digest morning-slot machinery a #117 overflow uses.
 */
export interface FeedbackDeps {
  tzForUser?: (userId: string) => Promise<string>;
  enqueueDigest?: (job: DigestJob) => void;
  armDigestFlush?: (userId: string, tz: string, now: Date) => void;
}

/**
 * Notification feedback SERVICE (#120, ADR-0004 §07) — applies a delivery outcome
 * to the store: move the surfaced memory's salience (and re-derive its heat/tier
 * so the change flows into §06 tiering), then fold the outcome into each of the
 * memory's topics' feedback, collecting any mute proposals. The pure math lives in
 * `feedback.ts`; this is the thin DB wiring around it, driven by a client push
 * action or the admin feed (the signal source is #120's stated dependency — this
 * server side is independently testable by calling it with a fake outcome).
 */

export interface OutcomeResult {
  /** The memory's salience after the delta. */
  salience: number;
  /** Topics that hit the 3-dismissal threshold this outcome and propose a mute. */
  muteProposals: string[];
}

/**
 * Record a delivery `outcome` for the memory a notification surfaced. Owner-scoped
 * + active-only: a missing/tombstoned/other-user memory is a no-op (`null`). The
 * salience delta re-derives heat/tier (as-of-now — the interaction is a touch);
 * each topic (tag) accrues its multiplier + dismissal streak. Returns the new
 * salience + any mute proposals.
 */
export async function recordNotificationOutcome(
  userId: string,
  memoryId: string,
  outcome: FeedbackOutcome,
): Promise<OutcomeResult | null> {
  const memory = await memoryRepository.findById(userId, memoryId);
  if (!memory || memory.status !== 'active') return null;

  // 1) Salience delta → re-derive heat/tier so it flows into tiering (#06).
  const salience = applySalienceDelta(memory.salience, outcome);
  const heat = computeHeat({
    type: memory.type,
    lastAccessedMsAgo: 0,
    accessCount: memory.accessCount,
    salience,
  });
  await memoryRepository.bumpSalience(memoryId, { salience, heat, tier: tierForHeat(heat) });

  // 2) Fold the outcome into each topic's feedback; collect mute proposals.
  const muteProposals: string[] = [];
  for (const topic of memory.tags) {
    const current = await notificationsRepository.getTopicFeedback(userId, topic);
    const { state, proposeMute } = reduceTopicFeedback(current, outcome);
    await notificationsRepository.upsertTopicFeedback(userId, topic, state);
    if (proposeMute) muteProposals.push(topic);
  }

  logger.info(
    { userId, memoryId, outcome, salience, muteProposals },
    'notification outcome recorded (feedback loop #120)',
  );
  return { salience, muteProposals };
}

/** The result of rating a notification from the in-app feed (#258). */
export interface FeedbackResult {
  /** The updated notification row (rating persisted). */
  notification: Notification;
  /** The #120 loop result, when the notification was memory-backed and active. */
  loop: OutcomeResult | null;
}

/**
 * Record an in-app feed rating (#258), owner-scoped. Effects, in order:
 *   1. persist the rating on the notification row (`feedback_outcome`/`feedback_at`)
 *      so a `glad` is countable for the #204 exit gate — this NEVER sets
 *      `dismissed_at`, so a `snoozed` is not a dismissal;
 *   2. on `snoozed` (§07.7, #300), re-arm ONE re-delivery at the next morning slot
 *      by routing the notification into the durable digest sink + arming the flush
 *      (the same 08:30-local machinery #117/#118 use — "matches the digest slot");
 *   3. feed the #120 loop (salience delta + per-topic multiplier) when the
 *      notification points at a memory — `glad`/`engaged` → ENGAGED, `not-useful`
 *      → DISMISSED, `snoozed` → SNOOZED. A missing/foreign notification returns
 *      `null` (invariant §2.1).
 */
export async function recordNotificationFeedback(
  userId: string,
  notificationId: string,
  outcome: NotificationFeedbackOutcome,
  now: Date = new Date(),
  deps: FeedbackDeps = {},
): Promise<FeedbackResult | null> {
  const notification = await notificationsRepository.recordFeedback(userId, notificationId, outcome, now);
  if (!notification) return null;

  // "Remind me later" → re-defer, not reject. Re-arm one morning-slot re-delivery
  // through the digest sink: a snooze-scoped delivery key (`snooze:{id}`) makes
  // repeated snoozes of the same notification collapse to one pending item, and
  // the flush's own `digest:{user}:{day}` key guarantees exactly-once (no
  // double-send). `dismissed_at` stays NULL (step 1 never touches it).
  if (outcome === 'snoozed') {
    const tzForUser = deps.tzForUser ?? ((id: string) => notificationsRepository.tzForUser(id));
    const enqueue = deps.enqueueDigest ?? enqueueDigest;
    const arm = deps.armDigestFlush ?? armDigestFlush;
    const tz = await tzForUser(userId);
    enqueue({
      userId,
      deliveryKey: `snooze:${notification.id}`,
      notificationId: notification.id,
      trigger: notification.trigger,
      title: notification.title,
      body: notification.body,
      memoryId: notification.memoryId,
    });
    arm(userId, tz, now);
  }

  let loop: OutcomeResult | null = null;
  if (notification.memoryId) {
    loop = await recordNotificationOutcome(userId, notification.memoryId, loopOutcomeFor(outcome));
  }

  logger.info(
    { userId, notificationId, outcome, memoryId: notification.memoryId },
    'notification feedback recorded (in-app feed #258)',
  );
  return { notification, loop };
}
