import { and, count, desc, eq, ilike, or, type SQL } from 'drizzle-orm';
import type { MemoryType, Tier } from '@thebrain/types';
import { db } from '../../db/client.js';
import { memories, type MemoryRow } from '../../db/schema.js';

/**
 * Operator cross-user memory store (#253, epic #90) — the ONE sanctioned
 * exception to the user-isolation invariant (§2.1, M8).
 *
 * WHY THIS IS A SEPARATE FILE. The owner-scoped `memory.repository.ts` bakes
 * `WHERE user_id = <caller>` into every read: a row owned by another user
 * resolves to `null`, structurally, so a caller can never read across users.
 * That invariant is deliberately NOT weakened here — these methods live in a
 * physically separate repository whose every read takes an EXPLICIT
 * `targetUserId` and is reachable only from `requireRole('superadmin')` routes,
 * so the cross-user surface is grep-ably distinct and never the default path.
 *
 * These methods perform NO auditing themselves — the service is the choke point
 * that writes the `admin_audit_log` row on every access, so the two can never
 * drift apart (a read that skipped the audit would be a bug caught in review).
 * Read-only: no cross-user writes exist in this ticket.
 */

/** The metadata + content fields the operator browser needs, minus embeddings. */
type OperatorMemoryRow = Pick<
  MemoryRow,
  | 'id'
  | 'type'
  | 'status'
  | 'tier'
  | 'heat'
  | 'isPrivate'
  | 'text'
  | 'summary'
  | 'tags'
  | 'createdAt'
  | 'updatedAt'
>;

const OPERATOR_MEMORY_COLUMNS = {
  id: memories.id,
  type: memories.type,
  status: memories.status,
  tier: memories.tier,
  heat: memories.heat,
  isPrivate: memories.isPrivate,
  text: memories.text,
  summary: memories.summary,
  tags: memories.tags,
  createdAt: memories.createdAt,
  updatedAt: memories.updatedAt,
} as const;

class AdminMemoryRepository {
  /**
   * One page of ANOTHER user's memories, hottest first, for the operator
   * browser. `targetUserId` is EXPLICIT and REQUIRED — the caller (the service,
   * behind `requireRole('superadmin')`) names whose memories it is reading, and
   * this is audited. Filters mirror the owner-facing browser (#56): `tier`/
   * `type` exact match, `q` case-insensitive substring over rawText OR summary.
   * All statuses are visible to the operator (including tombstoned) — this is a
   * debugging surface, not the owner's active working set. Returns the page +
   * the total count for that user.
   */
  async listByTargetUser(
    targetUserId: string,
    limit: number,
    offset: number,
    filters: { q?: string; tier?: Tier; type?: MemoryType } = {},
  ): Promise<{ rows: OperatorMemoryRow[]; total: number }> {
    const conditions: SQL[] = [eq(memories.userId, targetUserId)];
    if (filters.tier) conditions.push(eq(memories.tier, filters.tier));
    if (filters.type) conditions.push(eq(memories.type, filters.type));
    if (filters.q) {
      const pattern = `%${filters.q}%`;
      conditions.push(or(ilike(memories.rawText, pattern), ilike(memories.summary, pattern))!);
    }
    const where = and(...conditions);

    const rows = await db
      .select(OPERATOR_MEMORY_COLUMNS)
      .from(memories)
      .where(where)
      .orderBy(desc(memories.heat))
      .limit(limit)
      .offset(offset);

    const [totalRow] = await db.select({ total: count() }).from(memories).where(where);

    return { rows, total: Number(totalRow?.total ?? 0) };
  }

  /**
   * A single memory belonging to `targetUserId`, by id, for the operator
   * detail view. `targetUserId` is an EXPLICIT predicate: the operator names
   * whose memory they intend to read, and the row is only returned when it
   * actually belongs to that user — so a mistyped/foreign id resolves to
   * `null` (404) rather than silently reading a third user's memory. Returns
   * `null` when no such memory exists for that user.
   */
  async findByTargetUser(targetUserId: string, memoryId: string): Promise<OperatorMemoryRow | null> {
    const [row] = await db
      .select(OPERATOR_MEMORY_COLUMNS)
      .from(memories)
      .where(and(eq(memories.userId, targetUserId), eq(memories.id, memoryId)))
      .limit(1);
    return row ?? null;
  }
}

export const adminMemoryRepository = new AdminMemoryRepository();
export type { OperatorMemoryRow };
