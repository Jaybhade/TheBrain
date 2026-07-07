import { and, desc, eq, sql } from 'drizzle-orm';
import type { AdminAuditAction, AuditLogEntry } from '@thebrain/types';
import { db } from '../../db/client.js';
import { adminAuditLog } from '../../db/schema.js';

/**
 * The unified audit trail store (#255, epic #90). ONE append-only table behind
 * every privileged action. This repository is deliberately WRITE-ONCE + READ:
 * it exposes exactly `append` (insert) and `list` (cursor read). It has NO
 * update and NO delete method — the trail is structurally append-only (§2.3
 * spirit: nothing is mutated in the request path), and a grep-style test asserts
 * that no `db.update`/`db.delete` ever targets this table.
 *
 * Cross-user by design (the admin plane), so — unlike every user-data
 * repository — it does NOT scope by a per-row `userId`; access is gated at the
 * route (`requireRole('superadmin')` for the viewer). Writers pass the actor.
 */

/**
 * Opaque cursor for reverse-chron paging: `<createdAt>|<id>`. `createdAt` is the
 * DB's OWN full-microsecond-precision timestamp string (Postgres `timestamptz`
 * has µs precision; a JS `Date.toISOString()` truncates to ms, which would break
 * the `(created_at, id)` tie-break when many rows share a millisecond). So we
 * carry the raw string and let Postgres compare it as a `timestamptz`.
 */
function encodeCursor(createdAtRaw: string, id: string): string {
  return `${createdAtRaw}|${id}`;
}

function decodeCursor(cursor: string): { createdAtRaw: string; id: string } | null {
  const sep = cursor.indexOf('|');
  if (sep <= 0) return null;
  const createdAtRaw = cursor.slice(0, sep);
  const id = cursor.slice(sep + 1);
  if (createdAtRaw.length === 0 || id.length === 0) return null;
  // Guard: the timestamp part must be a parseable datetime (defends the SQL cast).
  if (Number.isNaN(new Date(createdAtRaw).getTime())) return null;
  return { createdAtRaw, id };
}

class AuditRepository {
  /**
   * Append ONE immutable audit row — WHO (`actorUserId`) did WHAT (`action`) to
   * WHOM (`targetUserId`, nullable) / WHAT-REF (`targetRef`, nullable), WHEN
   * (server-defaulted `created_at`), with structured `detail`. The only write
   * path into the trail.
   */
  async append(input: {
    actorUserId: string;
    action: AdminAuditAction;
    targetUserId: string | null;
    targetRef?: string | null;
    detail?: Record<string, unknown>;
  }): Promise<void> {
    await db.insert(adminAuditLog).values({
      actorUserId: input.actorUserId,
      action: input.action,
      targetUserId: input.targetUserId,
      targetRef: input.targetRef ?? null,
      detail: input.detail ?? {},
    });
  }

  /**
   * One reverse-chron (newest first) page of the trail for the operator viewer
   * (#255). Optional `actor`/`action`/`target` filters compose (AND). Cursor
   * pages on the stable `(created_at desc, id desc)` key: fetch `limit + 1` to
   * decide whether a next page exists without a separate count. Returns the page
   * plus the `nextCursor` (null on the last page).
   */
  async list(opts: {
    limit: number;
    cursor?: string;
    actor?: string;
    action?: AdminAuditAction;
    target?: string;
  }): Promise<{ entries: AuditLogEntry[]; nextCursor: string | null }> {
    const filters = [];
    if (opts.actor) filters.push(eq(adminAuditLog.actorUserId, opts.actor));
    if (opts.action) filters.push(eq(adminAuditLog.action, opts.action));
    if (opts.target) filters.push(eq(adminAuditLog.targetUserId, opts.target));

    if (opts.cursor) {
      const decoded = decodeCursor(opts.cursor);
      // A malformed cursor constrains to nothing (empty page) rather than
      // silently returning page one — the caller passed a bad token.
      if (!decoded) return { entries: [], nextCursor: null };
      // Rows strictly "older" than the cursor on the (created_at, id) key, done
      // as a single row-value comparison against the FULL-precision cursor
      // timestamp cast to timestamptz — no JS `Date` ms-truncation in the path.
      filters.push(
        sql`(${adminAuditLog.createdAt}, ${adminAuditLog.id}) < (${decoded.createdAtRaw}::timestamptz, ${decoded.id}::uuid)`,
      );
    }

    const where = filters.length > 0 ? and(...filters) : undefined;
    // Select the DB's own full-precision timestamp string alongside the row so
    // the emitted cursor round-trips without precision loss.
    const rows = await db
      .select({
        id: adminAuditLog.id,
        actorUserId: adminAuditLog.actorUserId,
        action: adminAuditLog.action,
        targetUserId: adminAuditLog.targetUserId,
        targetRef: adminAuditLog.targetRef,
        detail: adminAuditLog.detail,
        createdAt: adminAuditLog.createdAt,
        createdAtRaw: sql<string>`to_char(${adminAuditLog.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(adminAuditLog)
      .where(where)
      .orderBy(desc(adminAuditLog.createdAt), desc(adminAuditLog.id))
      .limit(opts.limit + 1);

    const hasMore = rows.length > opts.limit;
    const page = hasMore ? rows.slice(0, opts.limit) : rows;
    const last = page.at(-1);
    const nextCursor = hasMore && last ? encodeCursor(last.createdAtRaw, last.id) : null;

    return {
      entries: page.map((r) => ({
        id: r.id,
        actorUserId: r.actorUserId,
        action: r.action as AdminAuditAction,
        targetUserId: r.targetUserId,
        targetRef: r.targetRef,
        detail: r.detail,
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor,
    };
  }
}

export const auditRepository = new AuditRepository();
