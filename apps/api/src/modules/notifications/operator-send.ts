import { randomUUID } from 'node:crypto';
import type { OperatorSendRequest, OperatorSendResponse } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { adminRepository } from '../admin/admin.repository.js';
import { deliverNotification, type DeliverDeps } from './delivery.js';
import { notificationsRepository } from './notifications.repository.js';

/**
 * Operator-composed notifications (#262, epic #90, ADR-0004 §07). A superadmin
 * composes a notification and sends it to ONE user or BROADCASTS it to every
 * user. Every send flows through the SAME policy-governed delivery pipeline
 * (`deliverNotification`) as an autonomous surfacing — quiet-hours hold and the
 * token-bucket divert apply exactly as they do to any other push — so an
 * operator announcement can never bypass ADR-0004's anti-spam guarantees.
 *
 * IDEMPOTENCY: each send gets a fresh batch id. The delivery key is
 * `operator:{batchId}` for a single-user send and `operator:{batchId}:{userId}`
 * per recipient for a broadcast — the pipeline's INSERT-on-conflict on that key
 * makes re-running the same batch a zero-duplicate no-op (#114).
 *
 * TRIGGER: operator sends reuse the existing `insight` trigger (an operator
 * announcement IS a surfaced insight from the user's perspective) — no new
 * enum value / migration.
 *
 * CLASS: `TIMELY` (non-INTERRUPT), so quiet hours and the token bucket both
 * govern it like any ordinary surfacing. Escalating to INTERRUPT is a follow-up.
 *
 * AUDIT: every send appends one `admin_audit_log` row (#62's `writeAudit`)
 * recording the actor, the target user (null for a broadcast), and the batch +
 * recipient count in metadata. No new audit table (#255 is separate).
 */

/** The idempotent delivery key stem for an operator send. */
export function operatorDeliveryKey(batchId: string, userId?: string): string {
  return userId ? `operator:${batchId}:${userId}` : `operator:${batchId}`;
}

export interface OperatorSendDeps {
  /** Fixed batch id (injected in tests for a deterministic delivery key). */
  batchId?: string;
  /** Fixed clock threaded into the delivery pipeline (M10). */
  now?: Date;
  /** Delivery-pipeline overrides (tz resolver, token bucket, digest sink) for tests. */
  deliverDeps?: DeliverDeps;
  /** Override the broadcast roster read (tests). Defaults to the repository. */
  allUserIds?: () => Promise<string[]>;
}

/**
 * Send an operator-composed notification to one user or broadcast to all.
 * Routes each recipient through `deliverNotification` and writes one audit row.
 * Returns the batch id and the recipient count.
 */
export async function sendOperatorNotification(
  actorUserId: string,
  input: OperatorSendRequest,
  deps: OperatorSendDeps = {},
): Promise<OperatorSendResponse> {
  const batchId = deps.batchId ?? randomUUID();
  const now = deps.now ?? new Date();
  const deliverDeps: DeliverDeps = { now, ...deps.deliverDeps };

  const recipients: string[] =
    input.target.kind === 'user'
      ? [input.target.userId]
      : await (deps.allUserIds ?? (() => notificationsRepository.allUserIds()))();

  for (const userId of recipients) {
    await deliverNotification(
      {
        userId,
        deliveryKey: operatorDeliveryKey(batchId, input.target.kind === 'user' ? undefined : userId),
        trigger: 'insight',
        notificationClass: 'TIMELY',
        title: input.title,
        body: input.body,
        memoryId: null,
        deliverAt: now,
      },
      deliverDeps,
    );
  }

  await adminRepository.writeAudit({
    actorUserId,
    action: 'operator_notify',
    targetUserId: input.target.kind === 'user' ? input.target.userId : null,
    metadata: {
      target: input.target.kind,
      batchId,
      recipients: recipients.length,
      title: input.title,
    },
  });

  logger.info(
    { actorUserId, target: input.target.kind, batchId, recipients: recipients.length },
    'operator notification sent',
  );

  return { target: input.target.kind, batchId, recipients: recipients.length };
}
