import { desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { featureFlags, flagExposures, type FeatureFlagRow } from '../../db/schema.js';

/**
 * The ONLY DB access for feature flags (#264). Two tables:
 *   - `feature_flags`  — one row per flag key, admin-plane (superadmin route-gated),
 *      NOT per-user scoped (like `system_config`). Read all / read one / upsert / delete.
 *   - `flag_exposures` — the A/B readout log. `recordExposure` is idempotent per
 *      (user, flag) via ON CONFLICT DO NOTHING (the exposure-once AC). `variantCounts`
 *      is the admin-plane per-variant aggregate for `/admin/stats`.
 *
 * The exposure WRITE is owner-supplied (`userId` first, baked into the row); the
 * exposure aggregate READ is an admin-plane count (no per-user row, gated at the route).
 */
class FlagsRepository {
  /** Every flag, newest-changed first (for the operator list). */
  async list(): Promise<FeatureFlagRow[]> {
    return db.select().from(featureFlags).orderBy(desc(featureFlags.updatedAt));
  }

  /** One flag by key, or null when it doesn't exist. */
  async get(key: string): Promise<FeatureFlagRow | null> {
    const rows = await db.select().from(featureFlags).where(eq(featureFlags.key, key)).limit(1);
    return rows[0] ?? null;
  }

  /**
   * Create or update one flag (single-row-per-key, no history — the audit log #255
   * carries the trail). Returns the stored row so the caller can surface `updatedAt`.
   */
  async upsert(input: {
    key: string;
    description: string;
    enabled: boolean;
    variants: string[];
    rolloutPct: number;
    allowlist: string[];
    updatedBy: string;
    now: Date;
  }): Promise<FeatureFlagRow> {
    const values = {
      key: input.key,
      description: input.description,
      enabled: input.enabled,
      variants: input.variants,
      rolloutPct: input.rolloutPct,
      allowlist: input.allowlist,
      updatedBy: input.updatedBy,
      updatedAt: input.now,
    };
    const [row] = await db
      .insert(featureFlags)
      .values(values)
      .onConflictDoUpdate({
        target: featureFlags.key,
        set: {
          description: values.description,
          enabled: values.enabled,
          variants: values.variants,
          rolloutPct: values.rolloutPct,
          allowlist: values.allowlist,
          updatedBy: values.updatedBy,
          updatedAt: values.updatedAt,
        },
      })
      .returning();
    return row!;
  }

  /** Delete one flag by key. Returns true when a row was removed. */
  async delete(key: string): Promise<boolean> {
    const deleted = await db.delete(featureFlags).where(eq(featureFlags.key, key)).returning({ key: featureFlags.key });
    return deleted.length > 0;
  }

  /**
   * Log the FIRST exposure of `userId` to `flagKey` with the assigned `variant`.
   * Idempotent: the unique (user_id, flag_key) index + ON CONFLICT DO NOTHING means
   * a second (or concurrent) call is a no-op — exactly one row per (user, flag) ever
   * (the exposure AC). `userId` is baked into the row (§2.1). `now` is injected (§2.6).
   */
  async recordExposure(userId: string, input: { flagKey: string; variant: string | null; now: Date }): Promise<void> {
    await db
      .insert(flagExposures)
      .values({
        userId,
        flagKey: input.flagKey,
        variant: input.variant,
        firstExposedAt: input.now,
      })
      .onConflictDoNothing({ target: [flagExposures.userId, flagExposures.flagKey] });
  }

  /**
   * Per-variant DISTINCT-user exposure counts for one flag (the `/admin/stats`
   * readout, #264). A null variant (boolean flag / OUT user) is folded under the
   * 'control' bucket so every exposure is countable. Admin-plane aggregate —
   * gated at the route, not per-user scoped.
   */
  async variantCounts(flagKey: string): Promise<{ variant: string; count: number }[]> {
    const rows = await db
      .select({
        variant: sql<string>`coalesce(${flagExposures.variant}, 'control')`,
        count: sql<number>`count(*)::int`,
      })
      .from(flagExposures)
      .where(eq(flagExposures.flagKey, flagKey))
      .groupBy(sql`coalesce(${flagExposures.variant}, 'control')`);
    return rows.map((r) => ({ variant: r.variant, count: r.count }));
  }
}

export const flagsRepository = new FlagsRepository();
