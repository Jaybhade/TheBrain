import { evaluateFlag, type FlagDefinition, type FlagEvaluation } from '@thebrain/core';
import type { FeatureFlag, FlagExposureStats, FlagSnapshot } from '@thebrain/types';
import type { FeatureFlagRow } from '../../db/schema.js';
import { logger } from '../../shared/logger.js';
import { flagsRepository } from './flags.repository.js';

/**
 * DB-backed feature-flag service (#264, epic #90). The read side every server-side
 * consumer goes through, plus the operator write side. DISTINCT from runtime config
 * (#254): a flag's value VARIES PER USER (targeting + stable bucketing), so the unit
 * of evaluation is `(flag, userId)`, not a single system value.
 *
 * EVALUATION is a pure function of (the cached flag row, the userId) — the math lives
 * in `@thebrain/core` (`evaluateFlag`), so it is deterministic, has NO LLM/network,
 * and the same user always gets the same variant across restarts (the stability AC).
 *
 * CACHING mirrors #254: all flag rows are cached in-process with a short TTL so the
 * hot paths (the INFORM feed, a login snapshot) don't hit the DB per evaluation,
 * while an operator flag change still takes effect within the TTL without a restart.
 * A write busts the cache immediately. The clock is INJECTED (§2.6) so the TTL is
 * deterministic under test.
 *
 * EXPOSURE LOGGING is fire-and-forget OFF the response path (like the co-activation
 * log #259): the first evaluation per (user, flag) upserts one `flag_exposures` row
 * (ON CONFLICT DO NOTHING), so an A/B is readable, and a logging failure can never
 * affect the user's request.
 */

/** Short cache TTL: an operator flag change is honoured within this window, no restart. */
export const FLAGS_CACHE_TTL_MS = 5_000;

/** Map a DB row → the pure evaluation shape `@thebrain/core` consumes. */
function toDefinition(row: FeatureFlagRow): FlagDefinition {
  return {
    key: row.key,
    enabled: row.enabled,
    variants: row.variants,
    rolloutPct: row.rolloutPct,
    allowlist: row.allowlist,
  };
}

/** Map a DB row → the `@thebrain/types` wire shape for the operator UI. */
function toFeatureFlag(row: FeatureFlagRow): FeatureFlag {
  return {
    key: row.key,
    description: row.description,
    enabled: row.enabled,
    variants: row.variants,
    rolloutPct: row.rolloutPct,
    allowlist: row.allowlist,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy ?? null,
  };
}

/** The single-value a snapshot exposes per flag: a boolean flag → bool; variant → label; OUT → false. */
function snapshotValue(ev: FlagEvaluation): boolean | string {
  if (!ev.enabled) return false;
  return ev.variant ?? true;
}

class FlagsService {
  /** In-process cache of ALL flag definitions, refreshed as a set under one TTL. */
  private cache: { defs: Map<string, FlagDefinition>; expiresAtMs: number } | null = null;

  /** Load all flag definitions, from the cache when fresh, else the DB. */
  private async definitions(now: Date): Promise<Map<string, FlagDefinition>> {
    const nowMs = now.getTime();
    if (this.cache && this.cache.expiresAtMs > nowMs) {
      return this.cache.defs;
    }
    const rows = await flagsRepository.list();
    const defs = new Map<string, FlagDefinition>();
    for (const row of rows) defs.set(row.key, toDefinition(row));
    this.cache = { defs, expiresAtMs: nowMs + FLAGS_CACHE_TTL_MS };
    return defs;
  }

  /**
   * Evaluate one flag for one user (#264). Pure decision via `@thebrain/core`
   * against the cached definition; an UNKNOWN key evaluates to OFF (a consumer
   * referencing a not-yet-created flag safely sees the control). Fires a
   * fire-and-forget first-exposure log OFF the response path. `now` is injected so
   * the cache TTL + exposure timestamp are deterministic (§2.6).
   *
   * `logExposure` defaults true; a caller that only wants the value without
   * recording an exposure (e.g. building a full snapshot) can pass false.
   */
  async evaluate(
    userId: string,
    flagKey: string,
    now: Date = new Date(),
    logExposure = true,
  ): Promise<FlagEvaluation> {
    const defs = await this.definitions(now);
    const def = defs.get(flagKey);
    // Unknown flag → OFF (control). A consumer never crashes on a missing key.
    if (!def) return { enabled: false, variant: null };

    const ev = evaluateFlag(def, userId);
    if (logExposure) this.fireExposure(userId, flagKey, ev.variant, now);
    return ev;
  }

  /**
   * The caller's evaluated flag SNAPSHOT (#264): every known flag → the value this
   * user sees. Bucketing is resolved HERE (server-side) and only the resolved value
   * ships out — the client never learns the rollout %/allowlist. Snapshotting does
   * NOT log exposures (a snapshot is a bulk read, not a per-flag surfacing); the ONE
   * real consumer logs its exposure explicitly when it surfaces the flag.
   */
  async snapshot(userId: string, now: Date = new Date()): Promise<FlagSnapshot> {
    const defs = await this.definitions(now);
    const snapshot: FlagSnapshot = {};
    for (const [key, def] of defs) {
      snapshot[key] = snapshotValue(evaluateFlag(def, userId));
    }
    return snapshot;
  }

  /**
   * Fire-and-forget first-exposure log (mirrors `fireCoactivationLog` #259). Never
   * blocks or fails the caller: a logging/DB error is swallowed. Idempotent per
   * (user, flag) at the DB (ON CONFLICT DO NOTHING).
   */
  private fireExposure(userId: string, flagKey: string, variant: string | null, now: Date): void {
    void flagsRepository.recordExposure(userId, { flagKey, variant, now }).catch((err) => {
      logger.error({ err, userId, flagKey, event: 'flags.exposure-failed' }, 'flag exposure log failed');
    });
  }

  /** Every flag with provenance, for the operator list. Read-only; no audit. */
  async list(): Promise<FeatureFlag[]> {
    const rows = await flagsRepository.list();
    return rows.map(toFeatureFlag);
  }

  /** One flag by key, or null. */
  async get(key: string): Promise<FeatureFlag | null> {
    const row = await flagsRepository.get(key);
    return row ? toFeatureFlag(row) : null;
  }

  /**
   * Create or update one flag (#264), busting the cache so the change is live within
   * the process at once. Returns the previous definition (or null) + the new one so
   * the caller can audit the before/after (#255).
   */
  async upsert(
    key: string,
    input: { description: string; enabled: boolean; variants: string[]; rolloutPct: number; allowlist: string[] },
    actorUserId: string,
    now: Date = new Date(),
  ): Promise<{ before: FeatureFlag | null; after: FeatureFlag }> {
    const beforeRow = await flagsRepository.get(key);
    const row = await flagsRepository.upsert({ key, ...input, updatedBy: actorUserId, now });
    this.cache = null; // bust: the writer (and this process) sees the change at once.
    return {
      before: beforeRow ? toFeatureFlag(beforeRow) : null,
      after: toFeatureFlag(row),
    };
  }

  /**
   * Delete one flag (#264). Returns the deleted definition (for the audit before)
   * or null when it didn't exist. Busts the cache.
   */
  async delete(key: string, _actorUserId: string): Promise<FeatureFlag | null> {
    const beforeRow = await flagsRepository.get(key);
    if (!beforeRow) return null;
    await flagsRepository.delete(key);
    this.cache = null;
    return toFeatureFlag(beforeRow);
  }

  /** Per-variant distinct-user exposure counts for one flag (the `/admin/stats` readout). */
  async exposureStats(flagKey: string): Promise<FlagExposureStats> {
    const rows = await flagsRepository.variantCounts(flagKey);
    const byVariant: Record<string, number> = {};
    let total = 0;
    for (const { variant, count } of rows) {
      byVariant[variant] = count;
      total += count;
    }
    return { key: flagKey, byVariant, total };
  }

  /** Drop the in-process cache (test seam + boot reset). */
  resetCache(): void {
    this.cache = null;
  }
}

export const flagsService = new FlagsService();
