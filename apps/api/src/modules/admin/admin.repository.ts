import { count, desc, eq, sql } from 'drizzle-orm';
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
   * list. The count is a correlated sub-select so users with zero memories still
   * appear (a LEFT JOIN + GROUP BY would too, but the sub-select keeps the row
   * shape flat and the pagination window exact). Returns the page + the total.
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
        memoryCount: sql<number>`(SELECT count(*) FROM ${memories} WHERE ${memories.userId} = ${users.id})`,
      })
      .from(users)
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset(offset);

    const [totalRow] = await db.select({ total: count() }).from(users);

    return {
      total: Number(totalRow?.total ?? 0),
      users: rows.map((r) => ({
        id: r.id,
        email: r.email,
        displayName: r.displayName,
        role: r.role as UserRole,
        memoryCount: Number(r.memoryCount),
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
