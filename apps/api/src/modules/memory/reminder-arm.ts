import type { Memory, ProspectiveAttrs } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { scheduleReminder } from '../notifications/reminders-queue.js';
import { armDeadlineRamp, plannedLeads } from '../notifications/deadline-ramp.js';
import { memoryRepository } from './memory.repository.js';
import { parseReminder } from './reminder-parse.js';

/**
 * The "one dumb rule" applied during encode (#9): if a captured memory reads
 * like an intention with a future time, classify it `prospective`, arm the
 * trigger, and schedule a durable reminder. Non-matching captures are left
 * untouched (they stay episodic). Safe to call on every encoded memory.
 *
 * Returns true when a reminder was armed (for logging/tests). Never throws —
 * a parse/schedule failure must not break the encode flow.
 */
export async function maybeArmReminder(memory: Memory): Promise<boolean> {
  try {
    const trigger = parseReminder(memory.text);
    if (!trigger) return false;

    const deliverAt = new Date(trigger.deliverAtIso);
    const typeAttrs: ProspectiveAttrs = {
      triggerSpec: `${trigger.deliverAtIso} — ${trigger.phrase}`,
      fireState: 'armed',
    };

    await memoryRepository.armProspective(memory.id, deliverAt, typeAttrs);

    // Deadline-decay ramp (#119): a deadline far enough out (≥1 lead still in the
    // future) gets the escalating [7d,1d,3h,30m] ramp; a near-term intention
    // (all leads already past — e.g. "remind me in 10 min") keeps the single
    // fire-at-trigger reminder. Exactly one path fires, so no double-notify.
    if (plannedLeads(deliverAt, new Date()).length > 0) {
      armDeadlineRamp(memory.id, memory.userId, deliverAt);
    } else {
      scheduleReminder(memory.id, memory.userId, deliverAt);
    }
    logger.info(
      { memoryId: memory.id, deliverAt: trigger.deliverAtIso },
      'memory armed as prospective reminder',
    );
    return true;
  } catch (error) {
    logger.error({ err: error, memoryId: memory.id }, 'failed to arm reminder');
    return false;
  }
}
