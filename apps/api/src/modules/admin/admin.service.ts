import { count, sql as drizzleSql } from 'drizzle-orm';
import type {
  AdminUserListQuery,
  AdminUserListResponse,
  ConfigEntry,
  ConfigKey,
  FeatureFlag,
  FlagExposureStats,
  FlagUpsertRequest,
  RevokeSessionsResponse,
  UserRole,
  UserStatusChangeResponse,
} from '@thebrain/types';
import { CONFIG_REGISTRY } from '@thebrain/types';
import { db } from '../../db/client.js';
import { memories, users } from '../../db/schema.js';
import { ApiError } from '../../shared/http/api-error.js';
import { logger } from '../../shared/logger.js';
import { authRepository } from '../auth/auth.repository.js';
import { refreshTokenRepository } from '../auth/refresh-token.repository.js';
import { getAckLatencyStats } from '../memory/ack-latency.js';
import { getRecallLatencyStats } from '../memory/recall-latency.js';
import { ENCODE_QUEUE, getBoss } from '../memory/encode-queue.js';
import { getModelCostStats } from '../../platform/model-router/cost.js';
import { NIGHT_COMPLETE } from '../memory/consolidation-queue.js';
import { configService } from '../../platform/config/config.service.js';
import { flagsService } from '../../platform/flags/index.js';
import { adminRepository } from './admin.repository.js';
import { audit } from './audit.service.js';
import { buildExitGateStats } from './exit-gate.js';

/** A single service's health as surfaced by `/admin/health`. */
type ServiceStatus = { status: string };

/** Per-probe ceiling: a hung backing service must not hang the health request. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Race a health probe against a timer (#57). Pure + exported so the timeout
 * behaviour is unit-testable with no DB. Resolves to:
 *   - `{ status: 'ok' }`            when the probe resolves before `ms`,
 *   - `{ status: 'error: timeout' }` when the timer wins,
 *   - `{ status: 'error: <message>' }` when the probe throws.
 * `label` names the probe (e.g. `postgres`) for log diagnostics on failure.
 */
export async function withTimeout<T>(
  probe: () => Promise<T>,
  ms: number,
  label: string,
): Promise<ServiceStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ServiceStatus>((resolve) => {
    timer = setTimeout(() => {
      logger.warn({ probe: label, ms }, 'health probe timed out');
      resolve({ status: 'error: timeout' });
    }, ms);
  });
  const run = (async (): Promise<ServiceStatus> => {
    try {
      await probe();
      return { status: 'ok' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn({ err: error, probe: label }, 'health probe failed');
      return { status: `error: ${message}` };
    }
  })();
  try {
    return await Promise.race([run, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Trailing windows for the §13.2 exit-gate metrics, in days. */
const DISMISSAL_WINDOW_DAYS = 30;
const INSIGHT_WINDOW_DAYS = 7;
/** The §13.2 crit-3 incident window, in nights (matches the 14-night streak target). */
const CONSOLIDATION_WINDOW_NIGHTS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The user-LOCAL-agnostic `YYYY-MM-DD` night key `nights` before `now` (UTC), the
 * cutoff for the trailing-night incident window (#309). Derived purely from the
 * injected `now` (§2.6) so the boundary is deterministic — an incident 15 nights
 * ago is excluded with no wall-clock flake. `consolidation_run.night` is itself a
 * zero-padded `YYYY-MM-DD`, so a lexical `>=` against this cutoff is a date compare.
 */
function nightCutoff(now: Date, nights: number): string {
  return new Date(now.getTime() - nights * DAY_MS).toISOString().slice(0, 10);
}

export const adminService = {
  /**
   * Operator stats for the ops console. Includes the Phase-1 exit-gate block
   * (§13.2, feeds #204): tier-demotion %, notification dismissal rate,
   * consolidation-night streak, and proactive surfacings/week — the criteria that
   * are machine-derivable from current data, with honest caveats on those that
   * are not. `now` is injected so the trailing windows are deterministic (M10).
   */
  async getStats(now: Date = new Date()) {
    const userRows = await db.select({ userCount: count() }).from(users);
    const memoryRows = await db.select({ memoryCount: count() }).from(memories);
    const userCount = userRows[0]?.userCount ?? 0;
    const memoryCount = memoryRows[0]?.memoryCount ?? 0;
    const tierRows = await db
      .select({ tier: memories.tier, tierCount: count() })
      .from(memories)
      .groupBy(memories.tier);
    const memoriesByTier: Record<string, number> = {};
    for (const { tier, tierCount } of tierRows) {
      memoriesByTier[tier] = tierCount;
    }
    // Capture ACK latency (#73) — the Phase 0 exit gate requires p95 < 400ms to
    // be measured, not asserted. Process-local recent-sample summary.
    const captureAckLatency = getAckLatencyStats();
    // Synchronous recall latency (#308) — §13.2 exit criterion 2 requires HOT
    // recall p95 < 200ms to be measured, not asserted. Same process-local
    // reservoir shape as capture ACK latency above.
    const recallLatency = getRecallLatencyStats();
    // Per-call model cost (#107, ADR-0002 OQ3) — a rolling aggregate over the
    // process-local cost reservoir the router records each routed call into.
    const modelCost = getModelCostStats();

    // Phase-1 exit-gate telemetry (§13.2, #204). Fetch the raw aggregates through
    // the repository, then derive the metrics with pure, unit-tested math.
    const dismissalSince = new Date(now.getTime() - DISMISSAL_WINDOW_DAYS * DAY_MS);
    const insightSince = new Date(now.getTime() - INSIGHT_WINDOW_DAYS * DAY_MS);
    // The §13.2 crit-3 incident window is a NIGHT cutoff (a `YYYY-MM-DD`), not a
    // timestamp — `consolidation_run.night` is a local calendar date (#309).
    const incidentSinceNight = nightCutoff(now, CONSOLIDATION_WINDOW_NIGHTS);
    const [
      outcomes,
      outcomesByClass,
      outcomeTally,
      insightsSurfacedLast7d,
      gladRatedLast7d,
      completedConsolidationNights,
      consolidationIncidents14d,
    ] = await Promise.all([
      adminRepository.notificationOutcomeCounts(dismissalSince),
      adminRepository.notificationOutcomesByClass(dismissalSince),
      adminRepository.notificationOutcomeTally(dismissalSince),
      adminRepository.insightsSurfacedSince(insightSince),
      adminRepository.gladRatedSince(insightSince),
      adminRepository.completedConsolidationNights(NIGHT_COMPLETE),
      adminRepository.consolidationIncidents14d(incidentSinceNight),
    ]);
    const exitGate = buildExitGateStats({
      memoriesByTier,
      notificationsDelivered30d: outcomes.delivered,
      notificationsDismissed30d: outcomes.dismissed,
      notificationOutcomesByClass: outcomesByClass,
      notificationOutcomeTally: outcomeTally,
      insightsSurfacedLast7d,
      gladRatedLast7d,
      completedConsolidationNights,
      consolidationIncidents14d,
    });

    // Feature-flag A/B readout (#264, issue step 6): per-variant DISTINCT-user
    // exposure counts for every flag, so an operator can read the experiment split
    // straight from the ops console (joined against the exposure log).
    const flags = await flagsService.list();
    const flagExposures: FlagExposureStats[] = await Promise.all(
      flags.map((f) => flagsService.exposureStats(f.key)),
    );

    return { userCount, memoryCount, memoriesByTier, captureAckLatency, recallLatency, modelCost, exitGate, flagExposures };
  },

  /**
   * Service health for the ops console (#57). Two real probes run concurrently
   * under a 2s timeout each so the endpoint stays fast even when a backing
   * service hangs:
   *   - `postgres`: `SELECT 1` proves the primary store is reachable.
   *   - `queue`: `getQueue()` proves the durable pg-boss queue is started AND
   *     its Postgres connection is live (pg-boss is the queue — there is no
   *     separate broker). pg-boss v12 has no `getQueueSize`; `getQueue(name)`
   *     is the lightweight equivalent (reads the queue row in the pgboss schema).
   * `redis`/`nats` are `reserved`: not adopted this phase, so we report a
   * neutral status rather than a misleading `ok` or an alarming `error`.
   */
  async getHealth() {
    const [postgres, queue] = await Promise.all([
      withTimeout(() => db.execute(drizzleSql`SELECT 1`), PROBE_TIMEOUT_MS, 'postgres'),
      withTimeout(
        async () => {
          const boss = await getBoss();
          return boss.getQueue(ENCODE_QUEUE);
        },
        PROBE_TIMEOUT_MS,
        'queue',
      ),
    ]);
    return {
      services: {
        postgres,
        queue,
        redis: { status: 'reserved' },
        nats: { status: 'reserved' },
      },
    };
  },

  /** One page of the operator user list (#62): users + memory counts, newest first. */
  async listUsers(query: AdminUserListQuery): Promise<AdminUserListResponse> {
    const { users: page, total } = await adminRepository.listUsers(query.page, query.limit);
    return { users: page, total, page: query.page, limit: query.limit };
  },

  /**
   * Change a user's role (#62), audited. Throws 404 if the target doesn't exist.
   * Writes an `admin_audit_log` row recording the actor, target, and old→new role.
   */
  async changeUserRole(actorUserId: string, targetUserId: string, role: UserRole): Promise<{ role: UserRole }> {
    const target = await authRepository.findById(targetUserId);
    if (!target) throw ApiError.notFound('User not found');

    const updated = await adminRepository.updateRole(targetUserId, role);
    if (!updated) throw ApiError.notFound('User not found');

    await audit(actorUserId, 'role_change', { user: targetUserId }, { from: target.role, to: role });
    logger.info({ actorUserId, targetUserId, from: target.role, to: role }, 'admin changed user role');
    return { role: updated };
  },

  /**
   * Revoke all of a user's sessions (#62), audited. Throws 404 if the target
   * doesn't exist; otherwise revokes every active refresh token and records the
   * count in the audit trail.
   */
  async revokeUserSessions(actorUserId: string, targetUserId: string): Promise<RevokeSessionsResponse> {
    const target = await authRepository.findById(targetUserId);
    if (!target) throw ApiError.notFound('User not found');

    const revokedCount = await refreshTokenRepository.revokeAllForUser(targetUserId);
    await audit(actorUserId, 'session_revoke', { user: targetUserId }, { revokedCount });
    logger.info({ actorUserId, targetUserId, revokedCount }, 'admin revoked user sessions');
    return { revokedCount };
  },

  /**
   * Suspend a user (#267), audited. Superadmin-gated at the route. Rejects
   * SELF-suspension (an operator locking themselves out) with 400. Atomically
   * flips status → 'suspended' and revokes every live session (see
   * `adminRepository.suspendUser`) — NO user-data change (§2.3). Throws 404 if
   * the target doesn't exist. Records a `user_suspend` row with the revoked
   * count. `now` is injected (§2.6).
   */
  async suspendUser(
    actorUserId: string,
    targetUserId: string,
    now: Date = new Date(),
  ): Promise<UserStatusChangeResponse> {
    if (actorUserId === targetUserId) {
      throw ApiError.badRequest('Cannot suspend your own account');
    }
    const result = await adminRepository.suspendUser(targetUserId, actorUserId, now);
    if (!result) throw ApiError.notFound('User not found');

    await audit(
      actorUserId,
      'user_suspend',
      { user: targetUserId },
      { revokedCount: result.revokedCount },
    );
    logger.info(
      { actorUserId, targetUserId, revokedCount: result.revokedCount },
      'admin suspended user',
    );
    return { status: 'suspended', revokedCount: result.revokedCount };
  },

  /**
   * Reactivate a user (#267), audited. Superadmin-gated at the route. Flips
   * status → 'active' and clears the suspension stamps; the user logs in fresh.
   * NO user-data change (§2.3). Throws 404 if the target doesn't exist. Records a
   * `user_reactivate` row. `now` is injected (§2.6).
   */
  async reactivateUser(
    actorUserId: string,
    targetUserId: string,
    now: Date = new Date(),
  ): Promise<UserStatusChangeResponse> {
    const reactivated = await adminRepository.reactivateUser(targetUserId, now);
    if (!reactivated) throw ApiError.notFound('User not found');

    await audit(actorUserId, 'user_reactivate', { user: targetUserId }, {});
    logger.info({ actorUserId, targetUserId }, 'admin reactivated user');
    return { status: 'active', revokedCount: 0 };
  },

  /**
   * List every allowlisted runtime-config knob (#254) with its current effective
   * value, code default, override state, and last-changed provenance — for the
   * superadmin ops config panel. Read-only; no audit.
   */
  async listConfig(): Promise<ConfigEntry[]> {
    return configService.list();
  },

  /**
   * Change one runtime-config knob (#254), audited. The `{ key, value }` shape is
   * already validated at the route; here we apply the PER-KEY zod schema to
   * `value` — an invalid value is a boundary 400 (`ApiError.badRequest`), not a
   * 500. On success we persist (DB override + cache bust) and write ONE
   * `config_change` row on the unified trail (#255) with the before/after,
   * `targetRef` = the config key.
   */
  async setConfig(actorUserId: string, key: ConfigKey, value: unknown): Promise<ConfigEntry> {
    const parsed = CONFIG_REGISTRY[key].schema.safeParse(value);
    if (!parsed.success) {
      throw ApiError.badRequest(`Invalid value for config key "${key}"`, parsed.error.flatten());
    }

    const { before, after } = await configService.set(key, parsed.data, actorUserId);
    await audit(actorUserId, 'config_change', { ref: key }, { key, before, after });
    logger.info({ actorUserId, key }, 'admin changed runtime config');

    // Return the knob's fresh state so the UI can reflect it without a refetch.
    const entries = await configService.list();
    const entry = entries.find((e) => e.key === key);
    if (!entry) throw ApiError.internal('config entry vanished after set');
    return entry;
  },

  /**
   * List every feature flag (#264) for the superadmin ops panel. Read-only; no
   * audit. Each flag carries its kill switch, rollout %, variants, allowlist, and
   * last-changed provenance.
   */
  async listFlags(): Promise<FeatureFlag[]> {
    return flagsService.list();
  },

  /**
   * Create or update one feature flag (#264), audited. Superadmin-gated at the
   * route. The `{ description, enabled, variants, rolloutPct, allowlist }` shape is
   * already validated at the boundary. Persists (DB + cache bust) and writes ONE
   * `flag_change` row on the unified trail (#255) with the before/after,
   * `targetRef` = the flag key. Returns the flag's fresh state.
   */
  async upsertFlag(actorUserId: string, key: string, input: FlagUpsertRequest): Promise<FeatureFlag> {
    const { before, after } = await flagsService.upsert(key, input, actorUserId);
    await audit(actorUserId, 'flag_change', { ref: key }, { key, op: before ? 'update' : 'create', before, after });
    logger.info({ actorUserId, key, op: before ? 'update' : 'create' }, 'admin changed feature flag');
    return after;
  },

  /**
   * Delete one feature flag (#264), audited. Superadmin-gated at the route. Throws
   * 404 when the flag doesn't exist. Writes a `flag_change` row with the deleted
   * definition (`op: 'delete'`, `after: null`). The exposure log is retained (the
   * A/B history is not erased by removing the flag definition).
   */
  async deleteFlag(actorUserId: string, key: string): Promise<{ deleted: true }> {
    const before = await flagsService.delete(key, actorUserId);
    if (!before) throw ApiError.notFound('Feature flag not found');
    await audit(actorUserId, 'flag_change', { ref: key }, { key, op: 'delete', before, after: null });
    logger.info({ actorUserId, key, op: 'delete' }, 'admin deleted feature flag');
    return { deleted: true };
  },

  /** Per-variant exposure counts for one flag (#264 readout) — the A/B split. */
  async flagExposureStats(key: string): Promise<FlagExposureStats> {
    return flagsService.exposureStats(key);
  },
};
