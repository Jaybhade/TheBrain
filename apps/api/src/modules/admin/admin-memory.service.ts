import type {
  AdminMemoryListQuery,
  AdminMemoryListResponse,
  AdminMemoryView,
} from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { logger } from '../../shared/logger.js';
import { authRepository } from '../auth/auth.repository.js';
import { adminRepository } from './admin.repository.js';
import { adminMemoryRepository, type OperatorMemoryRow } from './admin-memory.repository.js';

/**
 * Operator cross-user memory browser (#253, epic #90). This service is the
 * single choke point for the ONE sanctioned exception to user-isolation (§2.1):
 * a superadmin reading ANOTHER user's memories. Two guarantees live HERE, not
 * in the repository, so they can never be bypassed by a caller who forgot:
 *
 *   1. AUDIT-EVERY-READ. Every list and every detail read writes an
 *      `admin_audit_log` row (WHO=operator, WHOM=target, WHAT, WHEN) before the
 *      response is returned. Reusing the #62 audit writer + table (no new
 *      migration).
 *   2. PRIVACY FENCE (§2.2). A private memory is surfaced to the operator as a
 *      redacted placeholder — its content (`text`/`summary`) is dropped and
 *      `redacted` is set — exactly as the third-party fence treats private
 *      memories for the owner. The operator sees that the memory EXISTS and its
 *      metadata; never its private content.
 *
 * The routes are gated by `requireRole('superadmin')`, so an `admin` (let alone
 * a plain `user`) never reaches this code — a defence the tests assert directly.
 */

/**
 * Project a raw operator row → the wire `AdminMemoryView`, applying the privacy
 * fence: a private memory's content is dropped and `redacted` flagged. Pure +
 * exported so the redaction rule is unit-testable with no DB.
 */
export function toOperatorView(row: OperatorMemoryRow): AdminMemoryView {
  const redacted = row.isPrivate;
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    tier: row.tier,
    heat: row.heat,
    isPrivate: row.isPrivate,
    redacted,
    // Fence: never surface a private memory's content to the operator.
    text: redacted ? null : row.text,
    summary: redacted ? null : row.summary,
    tags: row.tags,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const adminMemoryService = {
  /**
   * List another user's memories for the operator browser (#253), AUDITED.
   * Verifies the target exists (404 otherwise — no audit row for a phantom
   * target), reads the page through the explicit-target repository, fences
   * private content, then records ONE `memory_list_view` audit row capturing
   * the operator, target, filters, and how many rows were returned.
   */
  async listUserMemories(
    operatorUserId: string,
    targetUserId: string,
    query: AdminMemoryListQuery,
  ): Promise<AdminMemoryListResponse> {
    const target = await authRepository.findById(targetUserId);
    if (!target) throw ApiError.notFound('User not found');

    const offset = (query.page - 1) * query.limit;
    const { rows, total } = await adminMemoryRepository.listByTargetUser(
      targetUserId,
      query.limit,
      offset,
      { q: query.q, tier: query.tier, type: query.type },
    );
    const memories = rows.map(toOperatorView);

    await adminRepository.writeAudit({
      actorUserId: operatorUserId,
      action: 'memory_list_view',
      targetUserId,
      metadata: {
        page: query.page,
        limit: query.limit,
        returned: memories.length,
        total,
        filters: { tier: query.tier ?? null, type: query.type ?? null, q: query.q ?? null },
      },
    });
    logger.info(
      { operatorUserId, targetUserId, returned: memories.length, total },
      'superadmin listed another user\'s memories',
    );

    return { userId: targetUserId, memories, total, page: query.page, limit: query.limit };
  },

  /**
   * Read a single memory of another user for the operator detail view (#253),
   * AUDITED. 404s when the memory does not belong to the target user (no audit
   * row for a miss — nothing was read). On a hit, fences private content and
   * writes ONE `memory_detail_view` audit row (operator, target, memory id,
   * whether it was private/redacted).
   */
  async getUserMemory(
    operatorUserId: string,
    targetUserId: string,
    memoryId: string,
  ): Promise<AdminMemoryView> {
    const target = await authRepository.findById(targetUserId);
    if (!target) throw ApiError.notFound('User not found');

    const row = await adminMemoryRepository.findByTargetUser(targetUserId, memoryId);
    if (!row) throw ApiError.notFound('Memory not found');
    const view = toOperatorView(row);

    await adminRepository.writeAudit({
      actorUserId: operatorUserId,
      action: 'memory_detail_view',
      targetUserId,
      metadata: { memoryId, redacted: view.redacted, isPrivate: view.isPrivate },
    });
    logger.info(
      { operatorUserId, targetUserId, memoryId, redacted: view.redacted },
      'superadmin read another user\'s memory',
    );

    return view;
  },
};
