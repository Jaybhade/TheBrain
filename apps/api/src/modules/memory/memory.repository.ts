import { and, desc, eq, ilike, isNotNull, lt, or, sql } from 'drizzle-orm';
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
    isPrivate: row.isPrivate,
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
        isPrivate: memory.isPrivate,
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

  /**
   * Fetch a single memory by id, scoped to its owner (#110 — user-isolation
   * invariant, ADR-0003). `userId` is a REQUIRED predicate: a row owned by
   * another user resolves to `null` even when the caller knows its id, so a
   * cross-user read can never be returned — the scoping is structural (in the
   * query), not a convention a caller might forget. Used by the read API and by
   * the async encoder/reminder workers, which thread the owner through their
   * job payloads.
   */
  async findById(userId: string, id: string): Promise<Memory | null> {
    const [row] = await db
      .select()
      .from(memories)
      // Tombstoned rows are soft-deleted (#111): hidden from every read (detail,
      // and — via this method — the encode/reminder workers, which then no-op on
      // a row deleted before they ran). Only the audited purge job sees them.
      .where(
        and(eq(memories.userId, userId), eq(memories.id, id), eq(memories.status, 'active')),
      )
      .limit(1);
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

  /**
   * Read just the embedding column for a memory, owner-scoped (#110). Like
   * {@link findById}, `userId` is a required predicate so this read can never
   * return another user's vector (test/internal accessor).
   */
  async getEmbedding(userId: string, id: string): Promise<number[] | null> {
    const [row] = await db
      .select({ embedding: memories.embedding })
      .from(memories)
      .where(and(eq(memories.userId, userId), eq(memories.id, id)))
      .limit(1);
    return row?.embedding ?? null;
  }

  /**
   * Update the memory's text and rawText after async transcription (#6).
   * Called once the STT provider has produced a transcript, before embedding.
   */
  async updateText(id: string, text: string): Promise<void> {
    await db
      .update(memories)
      .set({ text, rawText: text, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * Classify a memory as prospective with a parsed time trigger (#9). Sets the
   * `type`, the `typeAttrs` payload ({ triggerSpec, fireState }) and the soft
   * `ttlAt`/deliver time. Used by the encoder when the "one dumb rule" matches.
   */
  async armProspective(
    id: string,
    deliverAt: Date,
    typeAttrs: MemoryTypeAttrs,
  ): Promise<void> {
    await db
      .update(memories)
      .set({ type: 'prospective', typeAttrs, ttlAt: deliverAt, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /** Merge a partial `typeAttrs` patch (e.g. flip fireState → 'fired') (#9). */
  async setTypeAttrs(id: string, typeAttrs: MemoryTypeAttrs): Promise<void> {
    await db
      .update(memories)
      .set({ typeAttrs, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /** Final encode step: mark `encoded` and record the placeholder summary. */
  async markEncoded(id: string, summary: string): Promise<void> {
    await db
      .update(memories)
      .set({ encodeState: 'encoded', summary, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * The owner's working set, hottest first, paginated (#52) with optional
   * browse filters (#56). Filters compose as AND: `tier`/`type` are exact
   * matches; `q` is a case-insensitive substring match over rawText OR summary.
   * Ordering, limit and offset are unchanged. Filters are optional so existing
   * callers keep their behaviour.
   */
  async listByUser(
    userId: string,
    limit: number,
    offset = 0,
    filters: { q?: string; tier?: Tier; type?: MemoryType } = {},
  ): Promise<Memory[]> {
    // Soft-delete (#111): the working set never includes tombstones.
    const conditions = [eq(memories.userId, userId), eq(memories.status, 'active')];
    if (filters.tier) conditions.push(eq(memories.tier, filters.tier));
    if (filters.type) conditions.push(eq(memories.type, filters.type));
    if (filters.q) {
      const pattern = `%${filters.q}%`;
      // rawText is NOT NULL; summary is nullable — ILIKE on null yields null
      // (never matches), so the OR safely falls back to rawText.
      conditions.push(
        or(ilike(memories.rawText, pattern), ilike(memories.summary, pattern))!,
      );
    }
    const rows = await db
      .select()
      .from(memories)
      .where(and(...conditions))
      .orderBy(desc(memories.heat))
      .limit(limit)
      .offset(offset);
    return rows.map(toMemory);
  }

  async search(userId: string, query: string, limit: number): Promise<Memory[]> {
    const rows = await db
      .select()
      .from(memories)
      // Soft-delete (#111): tombstones never surface in recall.
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          ilike(memories.text, `%${query}%`),
        ),
      )
      .limit(limit);
    return rows.map(toMemory);
  }

  /**
   * ANN recall (#5): cosine nearest-neighbour over the pgvector `embedding`
   * column, scoped to the owner. Only `active`, fully `encoded` rows with a
   * non-null embedding are eligible (a `pending`/`encoding` row has no vector
   * yet). The HNSW index `memories_embedding_hnsw` serves the `<=>` ordering.
   *
   * Returns a similarity `score` in [0, 1] (`1 - cosine_distance`), highest
   * first, capped at `k`. The query vector is bound as a pgvector literal.
   */
  async searchByVector(
    userId: string,
    queryVec: number[],
    k: number,
  ): Promise<Array<{ memory: Memory; score: number }>> {
    // pgvector accepts a bracketed JSON-like literal, e.g. "[0.1,0.2,...]".
    const vectorLiteral = `[${queryVec.join(',')}]`;
    const distance = sql<number>`${memories.embedding} <=> ${vectorLiteral}::vector`;
    const rows = await db
      .select({ row: memories, distance })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          eq(memories.encodeState, 'encoded'),
          isNotNull(memories.embedding),
        ),
      )
      .orderBy(distance)
      .limit(k);
    return rows.map(({ row, distance: d }) => ({
      memory: toMemory(row),
      // Clamp into [0, 1]; cosine distance is in [0, 2] but identical-direction
      // unit vectors sit at ~0 → score ~1.
      score: Math.max(0, Math.min(1, 1 - Number(d))),
    }));
  }

  /**
   * Soft-delete a memory (#111, §11/§12 "never hard-delete"). Flips an active,
   * owner-owned row to `tombstoned` and stamps `deletedAt`; the source row is
   * retained (reversible + audited). Owner-scoped (#110) and idempotent: the
   * `status = 'active'` predicate means a re-delete of an already-tombstoned row
   * affects nothing. Returns `true` only when an active row was tombstoned, so
   * the caller maps a miss (unknown / not-owned / already-deleted) to 404.
   */
  async softDelete(userId: string, id: string, deletedAt = new Date()): Promise<boolean> {
    const affected = await db
      .update(memories)
      .set({ status: 'tombstoned', deletedAt, updatedAt: deletedAt })
      .where(
        and(eq(memories.userId, userId), eq(memories.id, id), eq(memories.status, 'active')),
      )
      .returning({ id: memories.id });
    return affected.length > 0;
  }

  /**
   * The audited purge (#111): hard-DELETE only tombstones whose `deletedAt` is
   * strictly before `cutoff` (now − retention window). This is the ONLY path
   * that may physically remove a row, and never runs on the request path — the
   * purge job calls it. Returns the purged ids so the job can write an audit
   * log line. Active rows and not-yet-expired tombstones are never touched.
   */
  async purgeTombstonedBefore(cutoff: Date): Promise<string[]> {
    const purged = await db
      .delete(memories)
      .where(and(eq(memories.status, 'tombstoned'), lt(memories.deletedAt, cutoff)))
      .returning({ id: memories.id });
    return purged.map((r) => r.id);
  }
}

export const memoryRepository = new MemoryRepository();
