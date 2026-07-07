import { count, desc, eq, inArray } from 'drizzle-orm';
import type { AdminAuditAction, AdminUserSummary, UserRole } from '@thebrain/types';
import { db } from '../../db/client.js';
import { adminAuditLog, memories, users } from '../../db/schema.js';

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
