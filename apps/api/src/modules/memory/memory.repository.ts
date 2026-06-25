import { and, desc, eq, ilike } from 'drizzle-orm';
import type {
  CaptureSource,
  Memory,
  MemoryStatus,
  MemoryType,
  Tier,
} from '@thebrain/types';
import { db } from '../../db/client.js';
import { memories, type MemoryRow } from '../../db/schema.js';

/**
 * Postgres-backed memory store (Drizzle + pgvector). Scoped by user on every
 * query. Same method names/signatures as the former in-memory implementation.
 * `search` is a simple ILIKE match for now — real ANN search is issue #5.
 */

/** Map a DB row → the camelCase `Memory` contract (timestamps → ISO). */
function toMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    userId: row.userId,
    type: row.type as MemoryType,
    status: row.status as MemoryStatus,
    source: row.source as CaptureSource,
    rawText: row.rawText,
    text: row.text,
    heat: row.heat,
    tier: row.tier as Tier,
    salience: row.salience,
    accessCount: row.accessCount,
    entities: row.entities,
    tags: row.tags,
    links: row.links,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastAccessedAt: row.lastAccessedAt ? row.lastAccessedAt.toISOString() : null,
  };
}

class MemoryRepository {
  async insert(memory: Memory): Promise<Memory> {
    const [row] = await db
      .insert(memories)
      .values({
        id: memory.id,
        userId: memory.userId,
        type: memory.type,
        status: memory.status,
        source: memory.source,
        rawText: memory.rawText,
        text: memory.text,
        heat: memory.heat,
        tier: memory.tier,
        salience: memory.salience,
        accessCount: memory.accessCount,
        entities: memory.entities,
        tags: memory.tags,
        links: memory.links,
        expiresAt: memory.expiresAt ? new Date(memory.expiresAt) : null,
        version: memory.version,
        createdAt: new Date(memory.createdAt),
        updatedAt: new Date(memory.updatedAt),
        lastAccessedAt: memory.lastAccessedAt ? new Date(memory.lastAccessedAt) : null,
      })
      .returning();
    return toMemory(row!);
  }

  async listByUser(userId: string, limit: number): Promise<Memory[]> {
    const rows = await db
      .select()
      .from(memories)
      .where(eq(memories.userId, userId))
      .orderBy(desc(memories.heat))
      .limit(limit);
    return rows.map(toMemory);
  }

  async search(userId: string, query: string, limit: number): Promise<Memory[]> {
    const rows = await db
      .select()
      .from(memories)
      .where(and(eq(memories.userId, userId), ilike(memories.text, `%${query}%`)))
      .limit(limit);
    return rows.map(toMemory);
  }
}

export const memoryRepository = new MemoryRepository();
