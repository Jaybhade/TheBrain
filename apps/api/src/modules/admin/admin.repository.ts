import { and, count, desc, eq, gte, inArray, isNotNull } from 'drizzle-orm';
import type { AdminAuditAction, AdminUserSummary, UserRole } from '@thebrain/types';
import { db } from '../../db/client.js';
import { adminAuditLog, consolidationProgress, memories, notifications, users } from '../../db/schema.js';

/**
 * Operator user-management store (#62). All admin-surface reads/writes over the
 * user roster live here (repository-only DB access, like every other module).
 * These operate ACROSS users by design — this is the admin plane — so access is
 * gated at the route (`requireRole('admin')`), not by a per-row userId predicate.
 */
class AdminRepository {
  /**
   * One page of users (newest first) with their memory count, for the operator
   * list. Two queries: the user page window, then a single grouped count over just
   * those users' memories, merged in memory (zero-memory users default to 0). This
   * avoids a correlated sub-select while keeping the pagination window exact.
   * Returns the page + the total user count.
   */
  async listUsers(page: number, limit: number): Promise<{ users: AdminUserSummary[]; total: number }> {
    const offset = (page - 1) * limit;
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        role: users.role,
        createdAt: users.createdAt,
        lastActiveAt: users.lastActiveAt,
      })
      .from(users)
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset(offset);

    const ids = rows.map((r) => r.id);
    const counts = new Map<string, number>();
    if (ids.length > 0) {
      const countRows = await db
        .select({ userId: memories.userId, c: count() })
        .from(memories)
        .where(inArray(memories.userId, ids))
        .groupBy(memories.userId);
      for (const row of countRows) counts.set(row.userId, Number(row.c));
    }

    const [totalRow] = await db.select({ total: count() }).from(users);

    return {
      total: Number(totalRow?.total ?? 0),
      users: rows.map((r) => ({
        id: r.id,
        email: r.email,
        displayName: r.displayName,
        role: r.role as UserRole,
        memoryCount: counts.get(r.id) ?? 0,
        createdAt: r.createdAt.toISOString(),
        lastActiveAt: r.lastActiveAt ? r.lastActiveAt.toISOString() : null,
      })),
    };
  }

  /**
   * Exit-gate notification counts (§13.2, feeds #204) over a trailing window
   * anchored at `now` (injected so the derivation is deterministic, M10):
   *   - `delivered`: notifications with a `delivered_at` in the window,
   *   - `dismissed`: of those, the ones also dismissed.
   * Admin-plane aggregate over ALL users by design (gated at the route), so no
   * per-row userId predicate — mirrors `listUsers`.
   */
  async notificationOutcomeCounts(
    since: Date,
  ): Promise<{ delivered: number; dismissed: number }> {
    const [row] = await db
      .select({
        delivered: count(notifications.deliveredAt),
        dismissed: count(notifications.dismissedAt),
      })
      .from(notifications)
      .where(and(isNotNull(notifications.deliveredAt), gte(notifications.deliveredAt, since)));
    return {
      delivered: Number(row?.delivered ?? 0),
      dismissed: Number(row?.dismissed ?? 0),
    };
  }

  /**
   * Count of delivered `trigger='insight'` notifications (the J6 proactive-recall
   * output) delivered on/after `since` — the denominator for §13.2's "≥1 useful
   * surfacing/week". Admin-plane aggregate over all users.
   */
  async insightsSurfacedSince(since: Date): Promise<number> {
    const [row] = await db
      .select({ c: count() })
      .from(notifications)
      .where(
        and(
          eq(notifications.trigger, 'insight'),
          isNotNull(notifications.deliveredAt),
          gte(notifications.deliveredAt, since),
        ),
      );
    return Number(row?.c ?? 0);
  }

  /**
   * The distinct set of consolidation nights (user-LOCAL `YYYY-MM-DD`) that
   * reached the completion sentinel (`last_completed_job = 'complete'`). A night
   * is "completed" once ANY user finished it (quiet-day short-circuits count as
   * completed, ADR-0008); the pure streak math consumes this set. Admin-plane
   * aggregate over all users.
   */
  async completedConsolidationNights(completeSentinel: string): Promise<string[]> {
    const rows = await db
      .selectDistinct({ night: consolidationProgress.night })
      .from(consolidationProgress)
      .where(eq(consolidationProgress.lastCompletedJob, completeSentinel))
      .orderBy(desc(consolidationProgress.night));
    return rows.map((r) => r.night);
  }

  /** Change a user's role. Returns the new role, or null if no such user. */
  async updateRole(userId: string, role: UserRole): Promise<UserRole | null> {
    const updated = await db
      .update(users)
      .set({ role, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning({ role: users.role });
    return updated.length > 0 ? (updated[0]!.role as UserRole) : null;
  }

  /** Append one immutable admin-audit row (#62) — WHO did WHAT to WHOM, when. */
  async writeAudit(input: {
    actorUserId: string;
    action: AdminAuditAction;
    targetUserId: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await db.insert(adminAuditLog).values({
      actorUserId: input.actorUserId,
      action: input.action,
      targetUserId: input.targetUserId,
      metadata: input.metadata ?? {},
    });
  }
}

export const adminRepository = new AdminRepository();
