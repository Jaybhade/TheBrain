import { and, desc, eq, ilike } from 'drizzle-orm';
import type {
  CaptureSource,
  EncodeState,
  Memory,
  MemoryStatus,
  MemoryType,
  MemoryTypeAttrs,
  Provenance,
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
    encodeState: row.encodeState as EncodeState,
    source: row.source as CaptureSource,
    rawText: row.rawText,
    text: row.text,
    summary: row.summary,
    heat: row.heat,
    tier: row.tier as Tier,
    salience: row.salience,
    confidence: row.confidence,
    accessCount: row.accessCount,
    entities: row.entities,
    tags: row.tags,
    links: row.links,
    rawRef: row.rawRef,
    ttlAt: row.ttlAt ? row.ttlAt.toISOString() : null,
    provenance: row.provenance as Provenance,
    typeAttrs: row.typeAttrs as MemoryTypeAttrs,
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
        encodeState: memory.encodeState,
        source: memory.source,
        rawText: memory.rawText,
        text: memory.text,
        summary: memory.summary,
        heat: memory.heat,
        tier: memory.tier,
        salience: memory.salience,
        confidence: memory.confidence,
        accessCount: memory.accessCount,
        entities: memory.entities,
        tags: memory.tags,
        links: memory.links,
        rawRef: memory.rawRef,
        ttlAt: memory.ttlAt ? new Date(memory.ttlAt) : null,
        provenance: memory.provenance,
        typeAttrs: memory.typeAttrs,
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
