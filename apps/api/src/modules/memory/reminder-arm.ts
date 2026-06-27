import type { Memory, ProspectiveAttrs } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { scheduleReminder } from '../notifications/reminders-queue.js';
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
    scheduleReminder(memory.id, memory.userId, deliverAt);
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
