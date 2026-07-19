import { and, count, desc, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { AdminUserSummary, UserRole, UserStatus } from '@thebrain/types';
import { db } from '../../db/client.js';
import {
  consolidationProgress,
  consolidationRun,
  memories,
  notifications,
  refreshTokens,
  users,
} from '../../db/schema.js';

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
        status: users.status,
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
        status: r.status as UserStatus,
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
   * Per-triage-class exit-gate outcome counts (§13.2, #298, feeds #204) over the
   * SAME trailing window as {@link notificationOutcomeCounts} — `GROUP BY
   * triage_class` so a single noisy class (e.g. TIMELY) is diagnosable before it
   * drags the whole proactive layer into a mute. `triageClass` is null for
   * pre-#297 rows that predate the column (surfaced, never dropped). Admin-plane
   * aggregate over ALL users by design (gated at the route), mirroring the
   * overall counts above.
   */
  async notificationOutcomesByClass(
    since: Date,
  ): Promise<Array<{ triageClass: string | null; delivered: number; dismissed: number }>> {
    const rows = await db
      .select({
        triageClass: notifications.triageClass,
        delivered: count(notifications.deliveredAt),
        dismissed: count(notifications.dismissedAt),
      })
      .from(notifications)
      .where(and(isNotNull(notifications.deliveredAt), gte(notifications.deliveredAt, since)))
      .groupBy(notifications.triageClass);
    return rows.map((r) => ({
      triageClass: r.triageClass,
      delivered: Number(r.delivered),
      dismissed: Number(r.dismissed),
    }));
  }

  /**
   * Tally of delivered-in-window notifications by `feedback_outcome` rating
   * (§13.2, #298): the engaged/glad/not-useful split, so delivered surfaces are
   * attributable by outcome type and not only by the swipe-dismiss signal. Rows
   * with no rating (`feedback_outcome` NULL) fall into the null bucket and are
   * simply not folded into a named tally by the caller. Admin-plane aggregate.
   */
  async notificationOutcomeTally(
    since: Date,
  ): Promise<Array<{ outcome: string | null; count: number }>> {
    const rows = await db
      .select({
        outcome: notifications.feedbackOutcome,
        c: count(),
      })
      .from(notifications)
      .where(and(isNotNull(notifications.deliveredAt), gte(notifications.deliveredAt, since)))
      .groupBy(notifications.feedbackOutcome);
    return rows.map((r) => ({ outcome: r.outcome, count: Number(r.c) }));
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
   * Count of surfacings the user rated "glad it told me" (`feedback_outcome='glad'`,
   * the #204 exit-gate rating event from the #258 inform feed) with `feedback_at`
   * on/after `since` — the DIRECT §13.2 "≥1 useful surfacing/week" signal (#299),
   * not the fired-count proxy. Windowed on `feedback_at` (when the rating happened),
   * so re-rating an old surfacing this week counts this week. Admin-plane aggregate.
   */
  async gladRatedSince(since: Date): Promise<number> {
    const [row] = await db
      .select({ c: count() })
      .from(notifications)
      .where(and(eq(notifications.feedbackOutcome, 'glad'), gte(notifications.feedbackAt, since)));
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

  /**
   * Count of consolidation-run AUDIT incidents (§13.2 crit 3, #309) on nights
   * `>= sinceNight` — the "zero data-loss over 14 nights" half of the criterion,
   * measured rather than assumed. `incident` is the sticky per-night flag (a caught
   * job error today); the service passes the trailing-14-night cutoff derived from
   * the injected `now` (§2.6), so an incident 15 nights ago is excluded. `night` is
   * a zero-padded `YYYY-MM-DD`, so the lexical `>=` is a correct date comparison.
   * Admin-plane aggregate over ALL users by design (gated at the route, like
   * {@link completedConsolidationNights} and the other exit-gate aggregates), so no
   * per-row userId predicate.
   */
  async consolidationIncidents14d(sinceNight: string): Promise<number> {
    const [row] = await db
      .select({ c: count() })
      .from(consolidationRun)
      .where(and(eq(consolidationRun.incident, true), gte(consolidationRun.night, sinceNight)));
    return Number(row?.c ?? 0);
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

  /**
   * Suspend a user (#267) ATOMICALLY: in ONE transaction flip `status` →
   * 'suspended' (stamping `suspended_at`/`suspended_by`) AND revoke every active
   * refresh token. Either both land or neither does, so a suspended account can
   * never be left with a live session. Touches ONLY the status + session rows —
   * NO user-data mutation (invariant §2.3). Returns null when no such user, else
   * the count of sessions killed by THIS call. `now` is injected (§2.6).
   */
  async suspendUser(
    userId: string,
    actorUserId: string,
    now: Date = new Date(),
  ): Promise<{ revokedCount: number } | null> {
    return db.transaction(async (tx) => {
      const updated = await tx
        .update(users)
        .set({ status: 'suspended', suspendedAt: now, suspendedBy: actorUserId, updatedAt: now })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (updated.length === 0) return null;

      const revoked = await tx
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
        .returning({ id: refreshTokens.id });
      return { revokedCount: revoked.length };
    });
  }

  /**
   * Reactivate a user (#267): flip `status` → 'active' and clear the suspension
   * stamps. The user logs in fresh (suspension already revoked their sessions);
   * no session rows are created here. Touches ONLY the status columns — NO
   * user-data mutation (§2.3). Returns true if a row was updated, else false.
   */
  async reactivateUser(userId: string, now: Date = new Date()): Promise<boolean> {
    const updated = await db
      .update(users)
      .set({ status: 'active', suspendedAt: null, suspendedBy: null, updatedAt: now })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    return updated.length > 0;
  }
}

export const adminRepository = new AdminRepository();
