import { count, sql as drizzleSql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { memories, users } from '../../db/schema.js';

export const adminService = {
  async getStats() {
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
    return { userCount, memoryCount, memoriesByTier };
  },

  async getHealth() {
    let dbOk = false;
    try {
      await db.execute(drizzleSql`SELECT 1`);
      dbOk = true;
    } catch { /* intentional */ }
    return {
      services: {
        postgres: { status: dbOk ? 'ok' : 'error' },
        redis:    { status: 'unconfigured' },
        nats:     { status: 'unconfigured' },
        minio:    { status: 'unconfigured' },
      },
    };
  },
};
