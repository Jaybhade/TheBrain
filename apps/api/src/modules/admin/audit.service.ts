import type { AdminAuditAction, AuditLogQuery, AuditLogResponse } from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { auditRepository } from './audit.repository.js';

/**
 * The unified audit trail (#255, epic #90). Every privileged surface records
 * through the ONE `audit()` helper below, which appends to the ONE
 * `admin_audit_log` table. This replaces the ad-hoc per-feature writers (#62,
 * #253, #262) that each called their own `writeAudit` — there is now a single
 * trail and a single choke point.
 *
 * The trail is structurally append-only: this module exposes `audit` (append)
 * and `list` (read) and nothing else; the repository has no update/delete.
 */

/**
 * Append one audit row: WHO (`actor`) did WHAT (`action`) to WHOM (`target.user`)
 * / WHICH-THING (`target.ref`), with structured `detail`. The single sanctioned
 * way to write the trail — every privileged surface calls this.
 *
 * `target` is optional (broadcasts and account-less actions pass nothing);
 * `target.user` is the affected account id (nullable), `target.ref` an opaque
 * non-user handle (e.g. a memory id, a config key).
 */
export async function audit(
  actor: string,
  action: AdminAuditAction,
  target?: { user?: string | null; ref?: string | null },
  detail?: Record<string, unknown>,
): Promise<void> {
  await auditRepository.append({
    actorUserId: actor,
    action,
    targetUserId: target?.user ?? null,
    targetRef: target?.ref ?? null,
    detail,
  });
  logger.info(
    { actor, action, targetUserId: target?.user ?? null, targetRef: target?.ref ?? null },
    'audit',
  );
}

export const auditService = {
  audit,

  /**
   * One reverse-chron cursor page of the trail for the operator viewer (#255).
   * The route is superadmin-gated; this just applies the (optional)
   * actor/action/target filters and pages on the stable cursor.
   */
  async list(query: AuditLogQuery): Promise<AuditLogResponse> {
    const { entries, nextCursor } = await auditRepository.list({
      limit: query.limit,
      cursor: query.cursor,
      actor: query.actor,
      action: query.action,
      target: query.target,
    });
    return { entries, nextCursor };
  },
};
