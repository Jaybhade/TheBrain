import { eq } from 'drizzle-orm';
import type { ConfigKey } from '@thebrain/types';
import { db } from '../../db/client.js';
import { systemConfig, type SystemConfigRow } from '../../db/schema.js';

/**
 * The ONLY DB access for runtime config (#254). Single-row-per-key: reads one
 * row, reads all rows (for the operator list), and upserts one key. No history —
 * the unified audit log (#255) carries the before/after trail. This is the admin
 * plane (superadmin route-gated), so it is NOT per-user scoped (like the audit
 * repository); the actor is threaded through as `updatedBy` for provenance.
 */
class ConfigRepository {
  /** Fetch one key's row, or null when the key has no DB override (use the default). */
  async get(key: ConfigKey): Promise<SystemConfigRow | null> {
    const rows = await db.select().from(systemConfig).where(eq(systemConfig.key, key)).limit(1);
    return rows[0] ?? null;
  }

  /** Fetch every override row (for the operator list; keys with no row use defaults). */
  async list(): Promise<SystemConfigRow[]> {
    return db.select().from(systemConfig);
  }

  /**
   * Upsert one key's value + provenance. Single-row-per-key: on conflict we
   * overwrite `value`/`updatedBy`/`updatedAt`, never appending history. Returns
   * the stored row so the caller can surface the new `updatedAt`.
   */
  async set(key: ConfigKey, value: unknown, updatedBy: string, now: Date): Promise<SystemConfigRow> {
    const [row] = await db
      .insert(systemConfig)
      .values({ key, value, updatedBy, updatedAt: now })
      .onConflictDoUpdate({
        target: systemConfig.key,
        set: { value, updatedBy, updatedAt: now },
      })
      .returning();
    return row!;
  }
}

export const configRepository = new ConfigRepository();
