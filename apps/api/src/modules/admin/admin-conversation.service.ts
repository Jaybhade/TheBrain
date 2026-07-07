import type {
  AdminConversationDetail,
  AdminConversationListQuery,
  AdminConversationListResponse,
  AdminConversationSummary,
  AdminConversationTurnView,
} from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { logger } from '../../shared/logger.js';
import { authRepository } from '../auth/auth.repository.js';
import { audit } from './audit.service.js';
import {
  adminConversationRepository,
  type OperatorConversationDetailRow,
  type OperatorConversationRow,
  type OperatorTurnRow,
} from './admin-conversation.repository.js';

/**
 * Operator cross-user ask-conversation view (#266, epic #90). This service is the
 * single choke point for reading ANOTHER user's persisted conversations (#265) —
 * the recall-quality debugging surface. Two guarantees live HERE, not in the
 * repository, so a caller can never bypass them:
 *
 *   1. AUDIT-EVERY-READ. Every list and every detail read appends one row to the
 *      unified audit trail via the shared `audit()` helper (#255) — WHO=operator,
 *      WHOM=target, WHAT (+conversation id on detail) — before the response is
 *      returned. Conversations are more sensitive than memory rows; no unaudited
 *      path exists.
 *   2. PRIVACY FENCE (§2.2), the SAME policy #253 landed for the memory browser:
 *      a turn whose citations include a PRIVATE memory is surfaced with its
 *      `content` dropped and `redacted: true`. The operator sees that the turn
 *      EXISTS, its role/confidence/citations, and WHICH citations are private —
 *      never the content derived from a private memory.
 *
 * The routes are gated by `requireRole('superadmin')`, so an `admin` (let alone a
 * plain `user`) never reaches this code — a defence the tests assert directly.
 */

/** Project a list row → the wire `AdminConversationSummary`. */
function toSummary(row: OperatorConversationRow): AdminConversationSummary {
  return {
    id: row.id,
    userId: row.userId,
    sessionId: row.sessionId,
    title: row.title,
    turnCount: row.turnCount,
    createdAt: row.createdAt.toISOString(),
    lastTurnAt: row.lastTurnAt.toISOString(),
  };
}

/**
 * Project a turn row → the wire `AdminConversationTurnView`, applying the privacy
 * fence: a turn citing ANY private memory has its content dropped and `redacted`
 * flagged. `citedMemories` lists every cited id with its own privacy flag so the
 * UI can link non-private citations into the #253 memory browser and label the
 * private ones without leaking anything. Pure + exported so the redaction rule is
 * unit-testable with no DB.
 */
export function toTurnView(turn: OperatorTurnRow): AdminConversationTurnView {
  const privateSet = new Set(turn.privateCitedMemoryIds);
  const redacted = privateSet.size > 0;
  return {
    id: turn.id,
    role: turn.role === 'assistant' ? 'assistant' : 'user',
    // Fence: never surface content derived from a private memory to the operator.
    content: redacted ? null : turn.content,
    redacted,
    citedMemories: turn.citedMemoryIds.map((id) => ({ id, redacted: privateSet.has(id) })),
    confidenceBand: turn.confidenceBand,
    createdAt: turn.createdAt.toISOString(),
  };
}

/** Project a detail row → the wire `AdminConversationDetail`, fencing each turn. */
function toDetail(row: OperatorConversationDetailRow): AdminConversationDetail {
  return {
    id: row.id,
    userId: row.userId,
    sessionId: row.sessionId,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    lastTurnAt: row.lastTurnAt.toISOString(),
    turns: row.turns.map(toTurnView),
  };
}

export const adminConversationService = {
  /**
   * List another user's conversations for the operator view (#266), AUDITED.
   * Verifies the target exists (404 otherwise — no audit row for a phantom
   * target), reads one cursor page through the explicit-target repository, then
   * records ONE `conversation_list_view` audit row (operator, target, how many
   * rows returned).
   */
  async listUserConversations(
    operatorUserId: string,
    targetUserId: string,
    query: AdminConversationListQuery,
  ): Promise<AdminConversationListResponse> {
    const target = await authRepository.findById(targetUserId);
    if (!target) throw ApiError.notFound('User not found');

    const { rows, nextCursor } = await adminConversationRepository.listByTargetUser(
      targetUserId,
      query.limit,
      query.cursor,
    );
    const conversations = rows.map(toSummary);

    await audit(operatorUserId, 'conversation_list_view', { user: targetUserId }, {
      limit: query.limit,
      returned: conversations.length,
      cursor: query.cursor ?? null,
    });
    logger.info(
      { operatorUserId, targetUserId, returned: conversations.length },
      'superadmin listed another user\'s conversations',
    );

    return { userId: targetUserId, conversations, nextCursor };
  },

  /**
   * Read one conversation of another user + its turns for the operator transcript
   * (#266), AUDITED. 404s when the conversation does not belong to the target (no
   * audit row for a miss — nothing was read). On a hit, fences private-citation
   * turns and writes ONE `conversation_detail_view` audit row (operator, target,
   * conversation id, how many turns were redacted).
   */
  async getUserConversation(
    operatorUserId: string,
    targetUserId: string,
    conversationId: string,
  ): Promise<AdminConversationDetail> {
    const target = await authRepository.findById(targetUserId);
    if (!target) throw ApiError.notFound('User not found');

    const row = await adminConversationRepository.findByTargetUser(targetUserId, conversationId);
    if (!row) throw ApiError.notFound('Conversation not found');
    const detail = toDetail(row);
    const redactedTurns = detail.turns.filter((t) => t.redacted).length;

    await audit(
      operatorUserId,
      'conversation_detail_view',
      { user: targetUserId, ref: conversationId },
      { conversationId, turns: detail.turns.length, redactedTurns },
    );
    logger.info(
      { operatorUserId, targetUserId, conversationId, turns: detail.turns.length, redactedTurns },
      'superadmin read another user\'s conversation',
    );

    return detail;
  },
};
