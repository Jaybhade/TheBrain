import { computeHeat, tierForHeat } from '@thebrain/core';
import { logger } from '../../shared/logger.js';
import { memoryRepository } from '../memory/memory.repository.js';
import { notificationsRepository } from './notifications.repository.js';
import { type FeedbackOutcome, applySalienceDelta, reduceTopicFeedback } from './feedback.js';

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
