import {
  CONFIG_KEYS,
  CONFIG_REGISTRY,
  type ConfigEntry,
  type ConfigKey,
  type ConfigValue,
} from '@thebrain/types';
import { logger } from '../../shared/logger.js';
import { configRepository } from './config.repository.js';

/**
 * DB-backed runtime config service (#254, epic #90). The operator tunes a small
 * allowlist of system knobs from the UI instead of redeploying; this service is
 * the read side every consumer goes through.
 *
 * SEMANTICS: for a key, the DB override wins over the code default. A key with no
 * DB row (or a row whose stored value no longer passes the per-key schema — a
 * schema tightened after the value was set) falls back to the `CONFIG_REGISTRY`
 * default, so the system is always in a VALID state and a fresh install behaves
 * exactly like the old hardcoded constants.
 *
 * CACHING: values are cached in-process with a short TTL so the hot paths
 * (delivery pipeline, recall) don't hit the DB per call, while an operator change
 * still takes effect within the TTL without a restart. `set()` invalidates the
 * cache immediately so the writer sees its own change at once. The clock is
 * INJECTED (M10) so the TTL is deterministic under test.
 *
 * WRITE side (`set`) is superadmin-gated at the route; it validates against the
 * per-key schema, persists, audits the before/after via the unified trail (#255,
 * done in the admin service), and busts the cache.
 */

/** Short cache TTL: an operator change is honoured within this window, no restart. */
export const CONFIG_CACHE_TTL_MS = 5_000;

interface CacheEntry {
  value: unknown;
  /** Wall-clock ms at which this cache entry expires. */
  expiresAtMs: number;
}

class ConfigService {
  private readonly cache = new Map<ConfigKey, CacheEntry>();

  /**
   * The effective value for `key`: the DB override if present + valid, else the
   * code default. Cached for {@link CONFIG_CACHE_TTL_MS}. `now` is injected so the
   * TTL is testable; it defaults to the real clock for hot-path callers.
   */
  async get<K extends ConfigKey>(key: K, now: Date = new Date()): Promise<ConfigValue<K>> {
    const nowMs = now.getTime();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.value as ConfigValue<K>;
    }

    const def = CONFIG_REGISTRY[key];
    const row = await configRepository.get(key);

    let value: ConfigValue<K> = def.default as ConfigValue<K>;
    if (row) {
      const parsed = def.schema.safeParse(row.value);
      if (parsed.success) {
        value = parsed.data as ConfigValue<K>;
      } else {
        // A stored value that no longer validates (schema tightened since it was
        // set). Never serve an invalid knob — fall back to the default and warn.
        logger.warn(
          { key, issues: parsed.error.issues },
          'stored runtime config value failed its schema — using code default',
        );
      }
    }

    this.cache.set(key, { value, expiresAtMs: nowMs + CONFIG_CACHE_TTL_MS });
    return value;
  }

  /**
   * Persist a validated override for `key` and bust the cache so the change is
   * live immediately for this process (other instances pick it up within the
   * TTL). Returns the resolved before/after values so the caller can audit the
   * change (#255). The route validates `value` against the per-key schema BEFORE
   * calling this; we re-validate defensively so the service is safe on its own.
   */
  async set<K extends ConfigKey>(
    key: K,
    value: unknown,
    actorUserId: string,
    now: Date = new Date(),
  ): Promise<{ before: ConfigValue<K>; after: ConfigValue<K> }> {
    const def = CONFIG_REGISTRY[key];
    const parsed = def.schema.safeParse(value);
    if (!parsed.success) {
      // Defensive: the route already validated. A throw here is a programmer
      // error, not a request error, so a plain Error is correct (not ApiError).
      throw new Error(`invalid config value for ${key}: ${parsed.error.message}`);
    }

    const before = await this.get(key, now);
    const after = parsed.data as ConfigValue<K>;

    await configRepository.set(key, after, actorUserId, now);
    // Bust the cache so the writer (and this process) sees the change at once.
    this.cache.set(key, { value: after, expiresAtMs: now.getTime() + CONFIG_CACHE_TTL_MS });

    return { before, after };
  }

  /**
   * Every allowlisted knob with its current effective value, code default,
   * override state, and last-changed provenance — for the operator UI list.
   */
  async list(now: Date = new Date()): Promise<ConfigEntry[]> {
    const rows = await configRepository.list();
    const byKey = new Map(rows.map((r) => [r.key, r]));

    const entries: ConfigEntry[] = [];
    for (const key of CONFIG_KEYS) {
      const def = CONFIG_REGISTRY[key];
      const row = byKey.get(key);
      const value = await this.get(key, now);
      const overridden = row != null && def.schema.safeParse(row.value).success;
      entries.push({
        key,
        value,
        default: def.default,
        description: def.description,
        overridden,
        updatedBy: overridden ? (row!.updatedBy ?? null) : null,
        updatedAt: overridden ? row!.updatedAt.toISOString() : null,
      });
    }
    return entries;
  }

  /** Drop the in-process cache (test seam + boot reset). */
  resetCache(): void {
    this.cache.clear();
  }
}

export const configService = new ConfigService();
