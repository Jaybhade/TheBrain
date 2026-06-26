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
  async insert(memory: Memory, idempotencyKey?: string): Promise<Memory> {
    const [row] = await db
      .insert(memories)
      .values({
        id: memory.id,
        userId: memory.userId,
        idempotencyKey: idempotencyKey ?? null,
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

  /** Look up a capture by its idempotency key, scoped to the owner. */
  async findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<Memory | null> {
    const [row] = await db
      .select()
      .from(memories)
      .where(and(eq(memories.userId, userId), eq(memories.idempotencyKey, idempotencyKey)))
      .limit(1);
    return row ? toMemory(row) : null;
  }

  /** Fetch a single memory by id (used by the async encoder). */
  async findById(id: string): Promise<Memory | null> {
    const [row] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
    return row ? toMemory(row) : null;
  }

  /** Advance the encode-pipeline state (e.g. pending → encoding). */
  async updateEncodeState(id: string, encodeState: EncodeState): Promise<void> {
    await db
      .update(memories)
      .set({ encodeState, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * Persist the embedding vector for a memory (#4). The `embedding` column is
   * `vector(1024)`; drizzle-orm's pgvector type accepts the number[] directly.
   */
  async setEmbedding(id: string, vector: number[]): Promise<void> {
    await db
      .update(memories)
      .set({ embedding: vector, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /** Read just the embedding column for a memory (test/internal accessor). */
  async getEmbedding(id: string): Promise<number[] | null> {
    const [row] = await db
      .select({ embedding: memories.embedding })
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    return row?.embedding ?? null;
  }

  /** Final encode step: mark `encoded` and record the placeholder summary. */
  async markEncoded(id: string, summary: string): Promise<void> {
    await db
      .update(memories)
      .set({ encodeState: 'encoded', summary, updatedAt: new Date() })
      .where(eq(memories.id, id));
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
