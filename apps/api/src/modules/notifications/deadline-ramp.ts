import { type Job } from 'pg-boss';
import type { ProspectiveAttrs } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { getBoss } from '../memory/encode-queue.js';
import { memoryRepository } from '../memory/memory.repository.js';
import { notificationsRepository } from './notifications.repository.js';
import { deliverNotification } from './delivery.js';
import { deliveryKey } from './delivery-key.js';
import { triage } from './triage.js';

/**
 * Deadline-decay ramp (#119, ADR-0004 §07.4). A deadline isn't one notification —
 * it's a RAMP: a small set of escalating lead times before the due date, each at
 * a higher urgency than the last, so nudges start gentle and far out and grow
 * insistent only as the actionable window genuinely closes. Telling you about a
 * Friday deadline only Friday morning is useless; telling you hourly for a week is
 * torture — the ramp is the middle path.
 *
 *   for lead in [7d, 1d, 3h, 30m]:  fire at (due_at − lead), urgency = 1 − lead/7d
 *   completed signal → cancel the remaining leads
 *
 * The §07 spec runs this on Temporal (durable timers); per ADR-0004/0008 Temporal
 * is deferred, so we emulate it on the existing pg-boss delayed-job substrate: one
 * delayed job per FUTURE lead, `singletonKey = ramp:<memory>:<lead>` (idempotent —
 * a re-arm collapses onto the same jobs). Each lead's fire feeds the #115 triage
 * scorer with its ramped urgency × the memory's salience.
 *
 * The pure ramp math ({@link plannedLeads}, {@link urgencyForLeadMs}) is
 * clock-injectable + unit-tested; {@link runRampLead} is the extracted fire
 * handler (testable with a fake memory), and completion cancels remaining leads by
 * flipping `fireState` off `'armed'` — the handler skips any non-armed memory.
 */

export const DEADLINE_RAMP_QUEUE = 'deadline-ramp';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The ramp's denominator (§07.4): urgency reaches 0 at exactly one week out. */
export const WEEK_MS = 7 * DAY;

/** The escalating lead times before the deadline (§07.4). Index = the delivery key's lead_index. */
export const LEAD_TIMES_MS = [7 * DAY, 1 * DAY, 3 * HOUR, 30 * MIN] as const;

const QUEUE_OPTIONS = { retryLimit: 3, retryBackoff: true } as const;

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/**
 * The §07.4 urgency for a lead: `1 − lead/7d`, clamped to [0, 1]. So 7d → 0.0
 * (a whisper, almost always digested), 1d → 0.857, 3h → 0.982, 30m → 0.997
 * (INTERRUPT-class for anything salient — the last honest chance to act).
 */
export function urgencyForLeadMs(leadMs: number): number {
  return clamp01(1 - leadMs / WEEK_MS);
}

/** One armed lead: which ramp step, when it fires, and at what urgency. */
export interface PlannedLead {
  leadIndex: number;
  leadMs: number;
  urgency: number;
  /** Absolute instant this lead fires (`deadline − lead`). */
  fireAt: Date;
}

/**
 * The ramp leads still worth arming for `deadline` given `now`: each lead whose
 * fire instant (`deadline − lead`) is still in the FUTURE. Past leads (their
 * window already closed) are dropped — so a deadline < 30m out arms nothing here
 * (the caller falls back to a single immediate reminder), and a week-out deadline
 * arms all four. Pure + clock-injectable.
 */
export function plannedLeads(deadline: Date, now: Date): PlannedLead[] {
  return LEAD_TIMES_MS.map((leadMs, leadIndex) => ({
    leadIndex,
    leadMs,
    urgency: urgencyForLeadMs(leadMs),
    fireAt: new Date(deadline.getTime() - leadMs),
  })).filter((lead) => lead.fireAt.getTime() > now.getTime());
}

let queueReady: Promise<void> | null = null;
async function ensureQueue(): Promise<void> {
  if (!queueReady) {
    queueReady = (async () => {
      const boss = await getBoss();
      await boss.createQueue(DEADLINE_RAMP_QUEUE, QUEUE_OPTIONS);
    })();
  }
  return queueReady;
}

/** The payload of one armed ramp lead. */
interface RampJob {
  memoryId: string;
  userId: string;
  leadIndex: number;
  urgency: number;
}

/**
 * Arm the deadline-decay ramp for a prospective memory: one durable delayed job
 * per FUTURE lead of `deadline`, each keyed `ramp:<memory>:<lead>` so a re-arm
 * (e.g. a retried encode) collapses onto the same jobs. Fire-and-forget: errors
 * are logged, never surfaced to the (already-responded) caller. Returns nothing;
 * `plannedLeads` decides how many leads arm.
 */
export function armDeadlineRamp(memoryId: string, userId: string, deadline: Date, now = new Date()): void {
  void (async () => {
    try {
      await ensureQueue();
      const boss = await getBoss();
      const leads = plannedLeads(deadline, now);
      for (const lead of leads) {
        await boss.send(
          DEADLINE_RAMP_QUEUE,
          { memoryId, userId, leadIndex: lead.leadIndex, urgency: lead.urgency } satisfies RampJob,
          { startAfter: lead.fireAt, singletonKey: `ramp:${memoryId}:${lead.leadIndex}` },
        );
      }
      logger.info(
        { memoryId, leads: leads.map((l) => ({ leadIndex: l.leadIndex, fireAt: l.fireAt.toISOString() })) },
        'deadline ramp armed',
      );
    } catch (error) {
      logger.error({ err: error, memoryId }, 'failed to arm deadline ramp');
    }
  })();
}

/**
 * Cancel a ramp early because the intention was COMPLETED (§07.4 `completed`
 * signal): flip the memory's `fireState` to `'cancelled'` so every remaining lead
 * no-ops when it fires ({@link runRampLead} skips any non-`'armed'` memory). We
 * don't chase the individual pg-boss timers — a fired-but-skipped lead completes
 * cheaply and delivers nothing.
 */
export async function cancelDeadlineRamp(memoryId: string, userId: string): Promise<void> {
  const memory = await memoryRepository.findById(userId, memoryId);
  if (!memory) return;
  const attrs = memory.typeAttrs as Partial<ProspectiveAttrs>;
  await memoryRepository.setTypeAttrs(memoryId, { ...attrs, fireState: 'cancelled' });
}

/**
 * Fire one ramp lead: deliver a nudge whose triage CLASS comes from this lead's
 * ramped urgency × the memory's salience (#115). Skips silently when the memory
 * is gone, no longer active (tombstoned), not prospective, or no longer `'armed'`
 * (completed/cancelled → the ramp is cancelled). Unlike a one-shot reminder it
 * does NOT flip `fireState` — every lead in the ramp must fire in turn. Extracted
 * from the worker so it is unit-testable with a fake memory + spy delivery.
 */
export async function runRampLead(job: RampJob): Promise<void> {
  const memory = await memoryRepository.findById(job.userId, job.memoryId);
  if (!memory || memory.status !== 'active') return;
  const attrs = memory.typeAttrs as Partial<ProspectiveAttrs>;
  if (memory.type !== 'prospective' || attrs.fireState !== 'armed') return;

  // Feedback loop (#120): a topic the user keeps dismissing is demoted before it
  // reaches them via its learned multiplier (defaults to 1 with no history).
  const feedbackMultiplier = await notificationsRepository.effectiveMultiplier(job.userId, memory.tags);
  const { class: notificationClass } = triage({
    urgency: job.urgency,
    salience: memory.salience,
    feedbackMultiplier,
  });
  await deliverNotification({
    userId: job.userId,
    deliveryKey: deliveryKey(job.memoryId, job.leadIndex),
    trigger: 'time',
    notificationClass,
    title: 'Reminder',
    body: memory.text,
    memoryId: job.memoryId,
    deliverAt: new Date(),
  });

  logger.info(
    { memoryId: job.memoryId, leadIndex: job.leadIndex, urgency: job.urgency, notificationClass },
    'deadline ramp lead fired',
  );
}

let workerStarted = false;

/** Register the ramp fire worker on the shared pg-boss instance. Idempotent. */
export async function startDeadlineRampWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;
  await ensureQueue();
  const boss = await getBoss();
  await boss.work<RampJob>(DEADLINE_RAMP_QUEUE, async (jobs: Job<RampJob>[]) => {
    for (const job of jobs) await runRampLead(job.data);
  });
  logger.info('deadline-ramp queue worker started');
}
