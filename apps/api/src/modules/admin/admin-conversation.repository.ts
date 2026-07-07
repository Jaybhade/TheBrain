import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { ConfidenceBand } from '@thebrain/types';
import { db } from '../../db/client.js';
import {
  conversations,
  conversationTurns,
  memories,
  type ConversationRow,
} from '../../db/schema.js';

/**
 * Operator cross-user ask-conversation store (#266, epic #90) — read-only, the
 * SAME sanctioned exception to the user-isolation invariant (§2.1, M8) that
 * #253's `admin-memory.repository.ts` is for memories.
 *
 * WHY A SEPARATE FILE. The owner-scoped conversation methods on
 * `memory.repository.ts` (#265: `listConversations` / `getConversation`) bake
 * `WHERE user_id = <caller>` into every read, so a caller can never read another
 * user's threads. That invariant is deliberately NOT weakened — these methods
 * live in a physically separate repository whose every read takes an EXPLICIT
 * `targetUserId`, reachable only from `requireRole('superadmin')` routes, so the
 * cross-user surface is grep-ably distinct and never the default path.
 *
 * These methods do NO auditing themselves — the service is the choke point that
 * writes the `admin_audit_log` row on every access (so a read that skipped the
 * audit would be a bug caught in review). Read-only: no cross-user writes.
 */

/** A conversation-list row: thread metadata + turn count (for the operator list). */
type OperatorConversationRow = Pick<
  ConversationRow,
  'id' | 'userId' | 'sessionId' | 'title' | 'createdAt' | 'lastTurnAt'
> & { turnCount: number };

/** One turn row for the operator transcript, with the privacy of each cited memory resolved. */
interface OperatorTurnRow {
  id: string;
  role: string;
  content: string;
  citedMemoryIds: string[];
  /** The subset of `citedMemoryIds` that belong to a PRIVATE memory of the target. */
  privateCitedMemoryIds: string[];
  confidenceBand: ConfidenceBand | null;
  createdAt: Date;
}

/** A conversation-detail row: thread metadata + its turns (oldest-first). */
interface OperatorConversationDetailRow {
  id: string;
  userId: string;
  sessionId: string;
  title: string | null;
  createdAt: Date;
  lastTurnAt: Date;
  turns: OperatorTurnRow[];
}

/** Opaque reverse-chron cursor `<lastTurnAt>|<id>` — full µs precision like the audit viewer. */
function encodeCursor(lastTurnAtRaw: string, id: string): string {
  return `${lastTurnAtRaw}|${id}`;
}

function decodeCursor(cursor: string): { lastTurnAtRaw: string; id: string } | null {
  const sep = cursor.indexOf('|');
  if (sep <= 0) return null;
  const lastTurnAtRaw = cursor.slice(0, sep);
  const id = cursor.slice(sep + 1);
  if (lastTurnAtRaw.length === 0 || id.length === 0) return null;
  if (Number.isNaN(new Date(lastTurnAtRaw).getTime())) return null;
  return { lastTurnAtRaw, id };
}

class AdminConversationRepository {
  /**
   * One cursor page of ANOTHER user's ACTIVE conversations, newest-active first,
   * for the operator recall-quality view. `targetUserId` is EXPLICIT and REQUIRED
   * — the caller (the service, behind `requireRole('superadmin')`) names whose
   * threads it is reading, and this is audited. Tombstoned threads are excluded
   * (mirrors the owner-facing #265 list — a debugging view of what the user sees,
   * not of soft-deleted junk). Pages on the stable `(last_turn_at desc, id desc)`
   * key: fetch `limit + 1` to decide `nextCursor` without a separate count. Each
   * row carries a scalar-subquery turn count so the list needn't hydrate turns.
   */
  async listByTargetUser(
    targetUserId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ rows: OperatorConversationRow[]; nextCursor: string | null }> {
    const filters = [eq(conversations.userId, targetUserId), eq(conversations.status, 'active')];
    if (cursor) {
      const decoded = decodeCursor(cursor);
      // A malformed cursor constrains to nothing (empty page) rather than
      // silently returning page one — the caller passed a bad token.
      if (!decoded) return { rows: [], nextCursor: null };
      filters.push(
        sql`(${conversations.lastTurnAt}, ${conversations.id}) < (${decoded.lastTurnAtRaw}::timestamptz, ${decoded.id}::uuid)`,
      );
    }

    const rows = await db
      .select({
        id: conversations.id,
        userId: conversations.userId,
        sessionId: conversations.sessionId,
        title: conversations.title,
        createdAt: conversations.createdAt,
        lastTurnAt: conversations.lastTurnAt,
        // Count turns via a LEFT JOIN + GROUP BY (COUNT of the child pk, so a
        // thread with no turns counts 0 rather than 1 from the join's null row).
        turnCount: sql<number>`count(${conversationTurns.id})::int`,
        // The DB's own full-precision timestamp string so the cursor round-trips.
        lastTurnAtRaw: sql<string>`to_char(${conversations.lastTurnAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(conversations)
      .leftJoin(conversationTurns, eq(conversationTurns.conversationId, conversations.id))
      .where(and(...filters))
      .groupBy(conversations.id)
      .orderBy(desc(conversations.lastTurnAt), desc(conversations.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    const nextCursor = hasMore && last ? encodeCursor(last.lastTurnAtRaw, last.id) : null;

    return {
      rows: page.map((r) => ({
        id: r.id,
        userId: r.userId,
        sessionId: r.sessionId,
        title: r.title,
        createdAt: r.createdAt,
        lastTurnAt: r.lastTurnAt,
        turnCount: Number(r.turnCount ?? 0),
      })),
      nextCursor,
    };
  }

  /**
   * One ACTIVE conversation of `targetUserId` + its turns (oldest-first), for the
   * operator transcript view. `targetUserId` is an EXPLICIT predicate: a mistyped
   * or foreign id, or a tombstoned thread, resolves to `null` (→ 404) rather than
   * silently reading another user's conversation. For each turn we resolve WHICH
   * of its `citedMemoryIds` reference a PRIVATE memory of the target — one bulk
   * lookup, so the service can fence private-citation turns (§2.2, the #253
   * policy) without a per-turn query. Dangling cited ids (memory tombstoned) are
   * simply absent from the private set, exactly as they carry no content anyway.
   */
  async findByTargetUser(
    targetUserId: string,
    conversationId: string,
  ): Promise<OperatorConversationDetailRow | null> {
    const [conversation] = await db
      .select({
        id: conversations.id,
        userId: conversations.userId,
        sessionId: conversations.sessionId,
        title: conversations.title,
        createdAt: conversations.createdAt,
        lastTurnAt: conversations.lastTurnAt,
      })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.userId, targetUserId),
          eq(conversations.status, 'active'),
        ),
      )
      .limit(1);
    if (!conversation) return null;

    const turnRows = await db
      .select({
        id: conversationTurns.id,
        role: conversationTurns.role,
        content: conversationTurns.content,
        citedMemoryIds: conversationTurns.citedMemoryIds,
        confidenceBand: conversationTurns.confidenceBand,
        createdAt: conversationTurns.createdAt,
      })
      .from(conversationTurns)
      .where(eq(conversationTurns.conversationId, conversationId))
      .orderBy(asc(conversationTurns.createdAt));

    // One bulk lookup of which cited memories are PRIVATE — scoped to the target
    // (a cited id that is not the target's own memory is treated as non-private:
    // it carries no content we could leak here anyway).
    const allCitedIds = [...new Set(turnRows.flatMap((t) => t.citedMemoryIds))];
    const privateIds = new Set<string>();
    if (allCitedIds.length > 0) {
      const privateRows = await db
        .select({ id: memories.id })
        .from(memories)
        .where(
          and(
            eq(memories.userId, targetUserId),
            eq(memories.isPrivate, true),
            inArray(memories.id, allCitedIds),
          ),
        );
      for (const row of privateRows) privateIds.add(row.id);
    }

    return {
      id: conversation.id,
      userId: conversation.userId,
      sessionId: conversation.sessionId,
      title: conversation.title,
      createdAt: conversation.createdAt,
      lastTurnAt: conversation.lastTurnAt,
      turns: turnRows.map((t) => ({
        id: t.id,
        role: t.role,
        content: t.content,
        citedMemoryIds: t.citedMemoryIds,
        privateCitedMemoryIds: t.citedMemoryIds.filter((id) => privateIds.has(id)),
        confidenceBand: (t.confidenceBand as ConfidenceBand | null) ?? null,
        createdAt: t.createdAt,
      })),
    };
  }
}

export const adminConversationRepository = new AdminConversationRepository();
export type { OperatorConversationRow, OperatorConversationDetailRow, OperatorTurnRow };
