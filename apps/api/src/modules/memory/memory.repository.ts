import { and, asc, count, desc, eq, ilike, inArray, isNotNull, or, sql } from 'drizzle-orm';
import {
  EDGE_DECAY_AFTER_NIGHTS,
  EDGE_DECAY_FACTOR,
  EDGE_PRUNE_FLOOR,
  HEBBIAN_INCREMENT,
  MAX_EDGE_WEIGHT,
} from '@thebrain/core';
import type {
  CaptureSource,
  ConfidenceBand,
  Conversation,
  ConversationDetail,
  EncodeState,
  Entity,
  Memory,
  MemoryStatus,
  MemoryType,
  MemoryTypeAttrs,
  PersistedConversationTurn,
  Provenance,
  Tier,
} from '@thebrain/types';
import { db } from '../../db/client.js';
import {
  conversations,
  conversationTurns,
  entities,
  importBatches,
  memories,
  memoryEntities,
  recallCoactivation,
  type ConversationRow,
  type ConversationTurnRow,
  type MemoryRow,
} from '../../db/schema.js';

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
    parentCapture: row.parentCapture,
    originText: row.originText,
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
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    provenance: row.provenance as Provenance,
    typeAttrs: row.typeAttrs as MemoryTypeAttrs,
    version: row.version,
    encoderVersion: row.encoderVersion,
    isPrivate: row.isPrivate,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastAccessedAt: row.lastAccessedAt ? row.lastAccessedAt.toISOString() : null,
    heatAt: row.heatAt ? row.heatAt.toISOString() : null,
    tierChangedAt: row.tierChangedAt ? row.tierChangedAt.toISOString() : null,
  };
}

/** Map a conversation row → the camelCase `Conversation` contract (#265). */
function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    userId: row.userId,
    sessionId: row.sessionId,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    lastTurnAt: row.lastTurnAt.toISOString(),
  };
}

/** Map a turn row → the `PersistedConversationTurn` contract (#265). */
function toConversationTurn(row: ConversationTurnRow): PersistedConversationTurn {
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role as PersistedConversationTurn['role'],
    content: row.content,
    citedMemoryIds: row.citedMemoryIds,
    confidenceBand: (row.confidenceBand as ConfidenceBand | null) ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

class MemoryRepository {
  async insert(memory: Memory, idempotencyKey?: string, importBatchId?: string): Promise<Memory> {
    const [row] = await db
      .insert(memories)
      .values({
        id: memory.id,
        userId: memory.userId,
        idempotencyKey: idempotencyKey ?? null,
        importBatchId: importBatchId ?? null,
        parentCapture: memory.parentCapture ?? null,
        originText: memory.originText ?? null,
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
        deletedAt: memory.deletedAt ? new Date(memory.deletedAt) : null,
        provenance: memory.provenance,
        typeAttrs: memory.typeAttrs,
        version: memory.version,
        encoderVersion: memory.encoderVersion,
        isPrivate: memory.isPrivate,
        createdAt: new Date(memory.createdAt),
        updatedAt: new Date(memory.updatedAt),
        lastAccessedAt: memory.lastAccessedAt ? new Date(memory.lastAccessedAt) : null,
        heatAt: memory.heatAt ? new Date(memory.heatAt) : null,
        tierChangedAt: memory.tierChangedAt ? new Date(memory.tierChangedAt) : null,
      })
      .returning();
    return toMemory(row!);
  }

  /**
   * Insert a split-sibling object (#102, §04.5) with OBJECT-LEVEL idempotency.
   * The id is deterministic (`uuid5(parent_capture, n)`), so a re-processed
   * capture re-derives the exact same id; `onConflictDoNothing` on the primary
   * key makes the duplicate insert a NO-OP (AC2 — re-processing creates no
   * duplicate objects) instead of throwing. Returns the row that now exists for
   * that id (the freshly-inserted one, or the pre-existing one on conflict), or
   * `null` in the impossible case that neither is found. Owner-scoped read-back
   * (#110): the re-fetch is `findById(userId, id)`, never an unscoped lookup.
   *
   * A sibling carries `parent_capture` + `origin_text` from its parent so recall
   * can reconstruct context; `idempotency_key` is deliberately NOT set on
   * children (the capture-level key belongs to the capture row, index 0), so the
   * `(user_id, idempotency_key)` unique index is untouched by fan-out.
   */
  async insertChild(memory: Memory): Promise<Memory | null> {
    const inserted = await db
      .insert(memories)
      .values({
        id: memory.id,
        userId: memory.userId,
        parentCapture: memory.parentCapture ?? null,
        originText: memory.originText ?? null,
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
        deletedAt: memory.deletedAt ? new Date(memory.deletedAt) : null,
        provenance: memory.provenance,
        typeAttrs: memory.typeAttrs,
        version: memory.version,
        encoderVersion: memory.encoderVersion,
        isPrivate: memory.isPrivate,
        createdAt: new Date(memory.createdAt),
        updatedAt: new Date(memory.updatedAt),
        lastAccessedAt: memory.lastAccessedAt ? new Date(memory.lastAccessedAt) : null,
        heatAt: memory.heatAt ? new Date(memory.heatAt) : null,
        tierChangedAt: memory.tierChangedAt ? new Date(memory.tierChangedAt) : null,
      })
      .onConflictDoNothing({ target: memories.id })
      .returning();
    // On conflict `returning()` is empty (nothing was written); resolve to the
    // row that already occupies that id so the caller can enqueue it idempotently.
    const row = inserted[0];
    if (row) return toMemory(row);
    return this.findById(memory.userId, memory.id);
  }

  /**
   * Look up a capture by its idempotency key, scoped to the owner. Tombstoned
   * rows are excluded (#111): a retry after a delete must not resolve to the
   * soft-deleted row — it should be treated as absent so capture is honoured.
   */
  async findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<Memory | null> {
    const [row] = await db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.idempotencyKey, idempotencyKey),
          eq(memories.status, 'active'),
        ),
      )
      .limit(1);
    return row ? toMemory(row) : null;
  }

  /** Create a bulk-import batch record (#63); returns its generated id. */
  async createImportBatch(userId: string, accepted: number, rejected: number): Promise<string> {
    const [row] = await db
      .insert(importBatches)
      .values({ userId, accepted, rejected })
      .returning({ id: importBatches.id });
    return row!.id;
  }

  /** Load a batch's accepted/rejected counts, owner-scoped (#63). Null if not the caller's. */
  async getImportBatch(userId: string, batchId: string): Promise<{ accepted: number; rejected: number } | null> {
    const [row] = await db
      .select({ accepted: importBatches.accepted, rejected: importBatches.rejected })
      .from(importBatches)
      .where(and(eq(importBatches.id, batchId), eq(importBatches.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Encode progress for a batch's memories (#63): counts by `encode_state`,
   * owner-scoped. States absent from the corpus come back as 0.
   */
  async importBatchProgress(
    userId: string,
    batchId: string,
  ): Promise<{ pending: number; encoding: number; encoded: number }> {
    const rows = await db
      .select({ state: memories.encodeState, n: count() })
      .from(memories)
      .where(and(eq(memories.userId, userId), eq(memories.importBatchId, batchId)))
      .groupBy(memories.encodeState);
    const progress = { pending: 0, encoding: 0, encoded: 0 };
    for (const row of rows) {
      if (row.state === 'pending') progress.pending = Number(row.n);
      else if (row.state === 'encoding') progress.encoding = Number(row.n);
      else if (row.state === 'encoded') progress.encoded = Number(row.n);
    }
    return progress;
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
      .where(and(eq(memories.userId, userId), eq(memories.id, id)))
      .limit(1);
    return row ? toMemory(row) : null;
  }

  /**
   * All objects a single capture produced (#102, §04.5), owner-scoped (#110),
   * oldest-first by creation. Returns the index-0 capture row plus every split
   * sibling that shares `parent_capture`. Used to reconstruct a capture's full
   * object set (and by tests to assert the fan-out). Excludes tombstones is NOT
   * applied here — the caller decides; the split siblings are all active.
   */
  async findByParentCapture(userId: string, parentCapture: string): Promise<Memory[]> {
    const rows = await db
      .select()
      .from(memories)
      .where(and(eq(memories.userId, userId), eq(memories.parentCapture, parentCapture)))
      .orderBy(asc(memories.createdAt), asc(memories.id));
    return rows.map(toMemory);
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
   * `contentHash` (#97) is the sha256 of the text that produced this vector (the
   * summary) — stored alongside so a later re-encode of unchanged content can
   * short-circuit the embed call (§12 L2 cache).
   */
  async setEmbedding(id: string, vector: number[], contentHash?: string): Promise<void> {
    await db
      .update(memories)
      .set({
        embedding: vector,
        ...(contentHash !== undefined ? { contentHash } : {}),
        updatedAt: new Date(),
      })
      .where(eq(memories.id, id));
  }

  /**
   * Read the stored embedding-cache hash for a memory (#97). Null when the row
   * has never been embedded (first encode). The encoder compares this against
   * sha256(summary) and skips re-embedding on a match.
   */
  async getContentHash(id: string): Promise<string | null> {
    const [row] = await db
      .select({ contentHash: memories.contentHash })
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    return row?.contentHash ?? null;
  }

  /**
   * Record a structured summary plus the lossy-rewrite version trail (#97). Bumps
   * `version` to `version + 1` and appends a provenance.history entry
   * `{ v, summary, cause, at }`. The existing `provenance` (origin + prior
   * history) is preserved; only the new entry is appended. `cause` defaults to
   * `'summarize'` (the encoder path, #97); the recall-is-rewrite path (#147)
   * passes `'recall'` so the trail records WHY the summary changed.
   */
  async setSummaryWithProvenance(id: string, summary: string, cause = 'summarize'): Promise<void> {
    const [row] = await db
      .select({ version: memories.version, provenance: memories.provenance })
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    if (!row) return; // gone before encode finished — nothing to record.

    const provenance = row.provenance as Provenance;
    const newVersion = row.version + 1;
    const nextProvenance: Provenance = {
      ...provenance,
      history: [
        ...(provenance.history ?? []),
        { v: newVersion, summary, cause, at: new Date().toISOString() },
      ],
    };

    await db
      .update(memories)
      .set({ summary, version: newVersion, provenance: nextProvenance, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * Stamp the encoder's classified {@link MemoryType} (#96, §11.7) and record it
   * on the version trail. Bumps `version` to `version + 1` and appends a
   * `provenance.history` entry `{ v, summary, cause: 'classify', at }` (the
   * `summary` field carries the chosen type as the trail's human-readable note,
   * since the entry schema has no dedicated slot). Idempotent-friendly: a caller
   * only invokes this when the type actually CHANGES from the row's current type,
   * so a re-encode that lands on the same type appends nothing (no version churn).
   * Owner-scoping is NOT needed here — the encoder already fetched the row via
   * `findById(userId, id)` (#110) and passes the trusted id; this mirrors
   * {@link setSummaryWithProvenance}, which is also id-only.
   */
  async setTypeWithProvenance(id: string, type: MemoryType): Promise<void> {
    const [row] = await db
      .select({ version: memories.version, provenance: memories.provenance })
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    if (!row) return; // gone before encode finished — nothing to record.

    const provenance = row.provenance as Provenance;
    const newVersion = row.version + 1;
    const nextProvenance: Provenance = {
      ...provenance,
      history: [
        ...(provenance.history ?? []),
        { v: newVersion, summary: `type=${type}`, cause: 'classify', at: new Date().toISOString() },
      ],
    };

    await db
      .update(memories)
      .set({ type, version: newVersion, provenance: nextProvenance, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * Persist the encoder's per-type `typeAttrs` payload (#100, §11.7) and record
   * it on the version trail. Bumps `version` to `version + 1` and appends a
   * `provenance.history` entry `{ v, summary: 'typeAttrs', cause: 'type-attrs', at }`.
   * The payload is expected to already validate against `memoryTypeAttrsFor(type)`
   * (the caller re-validates before calling) — this method just persists + records
   * it. Idempotent-friendly: the caller only invokes it when it has a NON-EMPTY
   * payload to write, so a note that yields `{}` causes no version churn. Owner-
   * scoping is NOT needed here — the encoder already fetched the row via
   * `findById(userId, id)` (#110) and passes the trusted id; mirrors
   * {@link setTypeWithProvenance} / {@link setSummaryWithProvenance}, both id-only.
   */
  async setTypeAttrsWithProvenance(id: string, typeAttrs: MemoryTypeAttrs): Promise<void> {
    const [row] = await db
      .select({ version: memories.version, provenance: memories.provenance })
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    if (!row) return; // gone before encode finished — nothing to record.

    const provenance = row.provenance as Provenance;
    const newVersion = row.version + 1;
    const nextProvenance: Provenance = {
      ...provenance,
      history: [
        ...(provenance.history ?? []),
        { v: newVersion, summary: 'typeAttrs', cause: 'type-attrs', at: new Date().toISOString() },
      ],
    };

    await db
      .update(memories)
      .set({ typeAttrs, version: newVersion, provenance: nextProvenance, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * Persist the encoder's extracted `entities[]` + `tags[]` (#98). Entities are
   * structured graph-node candidates `{ key, text, role, resolved }` for the
   * associative-graph doorway (#79); tags are lowercased salient keywords. A
   * simple set-and-bump-updatedAt, modeled on {@link setEmbedding}; the
   * extraction stage is deterministic, so a re-encode overwrites with the same
   * values (idempotent).
   */
  async setEntitiesAndTags(id: string, entities: Entity[], tags: string[]): Promise<void> {
    await db
      .update(memories)
      .set({ entities, tags, updatedAt: new Date() })
      .where(eq(memories.id, id));
  }

  /**
   * Persist the encoder's derived `salience` + `confidence` and the recomputed
   * `heat`/`tier`/`ttlAt` (#99). Replaces the capture-time `0.6`/`0.7` stubs
   * with real, signal-derived values. Heat is `f(salience)` (§06/#78), so a new
   * salience must re-derive heat and the tier it buckets into here — leaving the
   * capture-time heat stale would desync ranking from the real importance.
   * `ttlAt` is the suggested forgetting horizon resolved to an absolute time (or
   * null to never expire). Modeled on {@link setEntitiesAndTags}; the scorer is
   * deterministic, so a re-encode overwrites with the same values (idempotent).
   */
  async setSalienceConfidence(
    id: string,
    fields: { salience: number; confidence: number; heat: number; tier: Tier; ttlAt: Date | null },
  ): Promise<void> {
    await db
      .update(memories)
      .set({
        salience: fields.salience,
        confidence: fields.confidence,
        heat: fields.heat,
        tier: fields.tier,
        ttlAt: fields.ttlAt,
        updatedAt: new Date(),
      })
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
   * Multi-object split (#102, §04.5): set object index 0's own `text` to its
   * split slice while retaining `origin_text` (the full raw capture) so recall
   * can reconstruct context. `rawText` is NOT overwritten — it keeps the verbatim
   * capture. Id-only like the other encode-stage setters (the worker already
   * fetched the row owner-scoped via `findById(userId, …)`, #110). Idempotent: a
   * re-encode re-derives the same slice + origin, so re-running is a no-op write.
   */
  async setSplitText(id: string, text: string, originText: string): Promise<void> {
    await db
      .update(memories)
      .set({ text, originText, updatedAt: new Date() })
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

  /**
   * Final encode step: advance `encoding → encoded`. The structured `summary`
   * is written separately by {@link setSummaryWithProvenance} (#97) before this
   * runs, so this no longer overwrites it.
   *
   * Also STAMPS the `encoder_version` (#103, §04) that produced these derivations.
   * This is the single choke point every encode (text + voice, first-time + re-
   * encode + backfill) passes through exactly once, so stamping here guarantees
   * "every newly-encoded object carries the current version" without touching the
   * individual `runEncode`/`runVoiceEncode` stage bodies. The version travels in
   * from the caller (the module constant `CURRENT_ENCODER_VERSION`) so the pure
   * DB layer stays free of the domain constant.
   */
  async markEncoded(id: string, encoderVersion: number): Promise<void> {
    await db
      .update(memories)
      .set({ encodeState: 'encoded', encoderVersion, updatedAt: new Date() })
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
    // Tombstone-aware (#111): list returns only `active` rows. Soft-deleted
    // memories are hidden until the audited purge job removes them for good.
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
      .where(
        and(
          eq(memories.userId, userId),
          // Tombstone-aware (#111): never surface soft-deleted rows in a read.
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
   * Keyword doorway β (#136, ADR-0004 §05.3 β / §11.4) — the LEXICAL leg of
   * hybrid retrieval: tip-of-the-tongue, exact IDs/codes, and typo-tolerant
   * matching that pure vector misses. Two complementary mechanisms over the FTS
   * surface (`summary` ⊕ `text`), same scope as {@link searchByVector} (owner
   * #110, `active` #111, fully `encoded` — a pending/encoding row has no settled
   * content to index):
   *
   *   1. FTS (the bm25-class scorer, PRIMARY): the STORED generated `search_tsv`
   *      column (migration 0013) matched with `websearch_to_tsquery('english',…)`
   *      — used, never `to_tsquery`, because it is tolerant of raw user input
   *      (quotes / `-` / `or`) and does not throw on stray punctuation. Ranked by
   *      `ts_rank_cd`, with a snippet from `ts_headline`. Serves the GIN index
   *      `memories_search_tsv_gin`.
   *   2. Trigram (the fuzzy FALLBACK): when FTS yields fewer than `k` hits (rare
   *      / misspelled tokens, names, IDs), widen with a `pg_trgm`
   *      `word_similarity(query, text) >= 0.3` match (ADR-0004 open-Q 3's default
   *      threshold) over `text`/`summary`, reusing the 0001 `gin_trgm_ops`
   *      indexes. This is what recovers `reyez` → `Reyes`, which FTS's lexeme
   *      matching cannot.
   *
   * Returns `[{ memory, score, headline }]` (the {@link searchByVector} shape +
   * a headline). Scoring / ordering:
   *   - FTS `ts_rank_cd` is unbounded, so it is normalised to [0,1] as
   *     `rank/(rank+1)` (a monotonic squash — preserves the ranking, needs no
   *     second pass over the result set).
   *   - Trigram hits carry their `word_similarity` (already in [0,1]).
   *   - FTS is the primary scorer, so ALL FTS hits sort ABOVE the trigram
   *     fallback: fallback rows are only appended, never interleaved, and only up
   *     to `k`, excluding ids FTS already returned. Within each leg, higher score
   *     first.
   *
   * NO fusion with vector / RRF here — that is the read-path SM (#80). All user
   * input is bound as a parameter (never string-concatenated into the SQL).
   */
  async searchByKeyword(
    userId: string,
    query: string,
    k: number,
  ): Promise<Array<{ memory: Memory; score: number; headline: string }>> {
    const tsquery = sql`websearch_to_tsquery('english', ${query})`;
    // `search_tsv` is the STORED generated tsvector from migration 0013. It is
    // NOT modeled in the Drizzle schema (no first-class tsvector type), so it is
    // referenced as a raw column identifier here.
    const searchTsv = sql`search_tsv`;
    // ts_rank_cd is unbounded ≥ 0; squash monotonically into [0,1].
    const rank = sql<number>`ts_rank_cd(${searchTsv}, ${tsquery})`;
    // A short snippet with the matched lexemes marked. coalesce(summary,text)
    // mirrors the tsvector's summary-first content order.
    const headline = sql<string>`ts_headline('english', coalesce(${memories.summary}, ${memories.text}), ${tsquery}, 'StartSel=<b>,StopSel=</b>,MaxFragments=1,MaxWords=18,MinWords=5')`;

    const ftsRows = await db
      .select({ row: memories, rank, headline })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          eq(memories.encodeState, 'encoded'),
          sql`${searchTsv} @@ ${tsquery}`,
        ),
      )
      .orderBy(desc(rank))
      .limit(k);

    const results: Array<{ memory: Memory; score: number; headline: string }> = ftsRows.map(
      ({ row, rank: r, headline: h }) => {
        const rankNum = Number(r);
        return {
          memory: toMemory(row),
          // rank/(rank+1) ∈ [0,1): monotonic in rank, preserves FTS ordering.
          score: rankNum / (rankNum + 1),
          headline: h ?? '',
        };
      },
    );

    // FTS satisfied the budget — no need to widen (FTS is the primary scorer).
    if (results.length >= k) return results;

    // Trigram fuzzy fallback: fill the remaining slots with word_similarity
    // matches FTS missed. word_similarity is asymmetric — (query, target) scores
    // how well the SHORT query matches a substring window of the target, which is
    // what "almost on my tongue" partials want. Threshold 0.3 (ADR-0004).
    const alreadyFound = new Set(results.map((res) => res.memory.id));
    const remaining = k - results.length;
    const sim = sql<number>`greatest(word_similarity(${query}, ${memories.text}), word_similarity(${query}, coalesce(${memories.summary}, '')))`;
    const trgmRows = await db
      .select({ row: memories, sim, headline })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          eq(memories.encodeState, 'encoded'),
          sql`${sim} >= 0.3`,
        ),
      )
      .orderBy(desc(sim))
      // Over-fetch then filter FTS dupes in-process, so exclusions never eat into
      // the `remaining` budget.
      .limit(remaining + alreadyFound.size);

    for (const { row, sim: s, headline: h } of trgmRows) {
      if (results.length >= k) break;
      if (alreadyFound.has(row.id)) continue;
      results.push({
        memory: toMemory(row),
        // Already [0,1]; appended after (below) every FTS hit — the fallback
        // never outranks the primary lexical scorer.
        score: Math.max(0, Math.min(1, Number(s))),
        headline: h ?? '',
      });
    }

    return results;
  }

  /**
   * Temporal doorway (#137, ADR-0004, §05.2/§05.3) — bounded time-range scan.
   *
   * The "when did I…" doorway: returns the owner's ACTIVE memories whose
   * event-time anchor `createdAt` (§11.2) falls in `[from, to]`, in time order
   * (ASCENDING — oldest → newest, the natural "what happened that week" reading),
   * capped at `k`. Per ADR-0004 this is usually a FILTER that gates the other
   * doorways (δ≈0), not a scorer — so it returns `{ memory, ts }` (ts = the
   * row's createdAt), not a score; callers wanting a recency score derive it from
   * `ts` via the pure {@link recencyPosition} helper in `recall.ts` (no fusion
   * here — that is #80).
   *
   * Window is INCLUSIVE on both bounds (`created_at BETWEEN from AND to`). The
   * optional `topic` is a case-insensitive substring match over `text` OR
   * `summary` — the same surface {@link listByUser}/{@link search} filter on
   * (FTS/trigram is the #79 keyword doorway, out of scope here). Owner-scoped
   * (#110) and tombstone-aware (#111: only `active` rows), so the planner can use
   * the partial `ix_mo_user_active_created` B-tree. Boundaries are bound as ISO
   * strings cast to `timestamptz` (the postgres driver rejects raw Date params).
   */
  async searchByTimeRange(
    userId: string,
    range: { from: Date; to: Date; topic?: string },
    k: number,
  ): Promise<Array<{ memory: Memory; ts: string }>> {
    const conditions = [
      eq(memories.userId, userId),
      eq(memories.status, 'active'),
      // Inclusive both ends; bound as ISO + ::timestamptz (no raw Date params).
      sql`${memories.createdAt} >= ${range.from.toISOString()}::timestamptz`,
      sql`${memories.createdAt} <= ${range.to.toISOString()}::timestamptz`,
    ];
    if (range.topic) {
      const pattern = `%${range.topic}%`;
      // summary is nullable — ILIKE on null never matches, so the OR safely
      // falls back to text (NOT NULL). Mirrors listByUser's `q` filter.
      conditions.push(or(ilike(memories.text, pattern), ilike(memories.summary, pattern))!);
    }
    const rows = await db
      .select()
      .from(memories)
      .where(and(...conditions))
      // Ascending = chronological "time order" (oldest first). Documented above.
      .orderBy(memories.createdAt)
      .limit(k);
    return rows.map((row) => ({ memory: toMemory(row), ts: row.createdAt.toISOString() }));
  }

  /**
   * Temporal doorway (#137) — last occurrence: the owner's single MOST-RECENT
   * ACTIVE memory matching an optional `topic` (`ORDER BY created_at DESC LIMIT
   * 1`). Answers "when did I last…". Owner-scoped (#110), tombstone-aware (#111),
   * topic filter as in {@link searchByTimeRange}. Returns null when nothing
   * matches. {@link firstOccurrence} is the ASC mirror.
   */
  async lastOccurrence(userId: string, opts: { topic?: string } = {}): Promise<Memory | null> {
    return this.occurrence(userId, opts.topic, 'desc');
  }

  /**
   * Temporal doorway (#137) — first occurrence: the owner's single EARLIEST
   * ACTIVE memory matching an optional `topic` (`ORDER BY created_at ASC LIMIT
   * 1`). The ASC mirror of {@link lastOccurrence} ("when did I first…").
   */
  async firstOccurrence(userId: string, opts: { topic?: string } = {}): Promise<Memory | null> {
    return this.occurrence(userId, opts.topic, 'asc');
  }

  /** Shared body for {@link lastOccurrence}/{@link firstOccurrence}. */
  private async occurrence(
    userId: string,
    topic: string | undefined,
    direction: 'asc' | 'desc',
  ): Promise<Memory | null> {
    const conditions = [eq(memories.userId, userId), eq(memories.status, 'active')];
    if (topic) {
      const pattern = `%${topic}%`;
      conditions.push(or(ilike(memories.text, pattern), ilike(memories.summary, pattern))!);
    }
    const [row] = await db
      .select()
      .from(memories)
      .where(and(...conditions))
      .orderBy(direction === 'desc' ? desc(memories.createdAt) : memories.createdAt)
      .limit(1);
    return row ? toMemory(row) : null;
  }

  /**
   * The owner's single most-recent ACTIVE memory created STRICTLY before a given
   * time (#101 attention gate, self-cancel rule). Used to resolve which prior
   * capture a "scratch that" command should tombstone — the immediately prior
   * active capture by the SAME user. Owner-scoped (#110) and tombstone-aware
   * (#111): only `active` rows are eligible. Returns null when there is no prior
   * capture (then the self-cancel is a no-op — we keep it, never error).
   */
  async findPriorActive(userId: string, beforeCreatedAt: Date): Promise<Memory | null> {
    const [row] = await db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          // Bind the boundary as an ISO string + cast to timestamptz; the
          // postgres driver rejects a raw Date instance in a parameter slot.
          sql`${memories.createdAt} < ${beforeCreatedAt.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(desc(memories.createdAt))
      .limit(1);
    return row ? toMemory(row) : null;
  }

  /**
   * The owner's ACTIVE memories created within a recent window before `id`'s own
   * creation time, that already carry an embedding — the near-duplicate fold
   * candidates (#101 attention gate, §04.4). Owner-scoped (#110) and
   * tombstone-aware (#111). Excludes `id` itself and any row WITHOUT an embedding
   * (a private/fenced row may have none — never fold without a vector). Returned
   * EARLIEST first so the caller folds into the earliest qualifying match.
   * Modeled on {@link searchByVector}'s active+embedding predicate, but window-
   * scoped by `createdAt` rather than ordered by cosine — the cosine compare runs
   * in-process over these few recent vectors (no off-box call, #112).
   */
  async findRecentActiveWithEmbedding(
    userId: string,
    id: string,
    sinceCreatedAt: Date,
    beforeCreatedAt: Date,
  ): Promise<Array<{ id: string; embedding: number[] }>> {
    const rows = await db
      .select({ id: memories.id, embedding: memories.embedding })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          isNotNull(memories.embedding),
          sql`${memories.id} <> ${id}`,
          // Bind window boundaries as ISO strings + cast to timestamptz; the
          // postgres driver rejects a raw Date instance in a parameter slot.
          sql`${memories.createdAt} >= ${sinceCreatedAt.toISOString()}::timestamptz`,
          sql`${memories.createdAt} < ${beforeCreatedAt.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(memories.createdAt);
    return rows
      .filter((r): r is { id: string; embedding: number[] } => r.embedding != null)
      .map((r) => ({ id: r.id, embedding: r.embedding }));
  }

  /**
   * Bump an active memory's `salience` (clamped ≤ 1) and re-derive its
   * `heat`/`tier` so ranking stays in sync (#101 near-duplicate fold). Modeled on
   * {@link setSalienceConfidence} but salience-only — confidence/ttl are left
   * untouched; this is a reinforcement, not a re-score. The caller supplies the
   * recomputed heat/tier (it owns the `computeHeat`/`tierForHeat` import). Returns
   * the new salience for logging/tests.
   */
  async bumpSalience(
    id: string,
    fields: { salience: number; heat: number; tier: Tier },
  ): Promise<void> {
    await db
      .update(memories)
      .set({
        salience: fields.salience,
        heat: fields.heat,
        tier: fields.tier,
        updatedAt: new Date(),
      })
      .where(eq(memories.id, id));
  }

  /**
   * On-access re-warm (#131, ADR-0003 §06.3) — the ONE cheap synchronous thing
   * the read path does on recall: a single owner-scoped UPDATE on the active row
   * that stamps `last_accessed_at = now()`, bumps `access_count` by exactly one,
   * writes the freshly recomputed `heat` + `heat_at = now()`, and promotes the
   * object straight to HOT (`tier='hot'`, `tier_changed_at=now()`).
   *
   * Recall ALWAYS WINS: the tier is forced to `hot`, bypassing the bands and the
   * dwell damping (§06.5) that gate automatic drift — so a COOL object snaps to
   * HOT on a single recall regardless of the recomputed heat value. The heavy
   * physical tier reconciliation is left to the scheduled job (#167). The caller
   * owns the `computeHeat` import and passes the recomputed `heat` (it needs the
   * row's `type`/`salience` + the NEW `access_count`), mirroring {@link bumpSalience}.
   *
   * Owner-scoped (#110) + active-only (#111): a row owned by someone else, a
   * missing one, or a tombstone matches nothing and returns `null` (no write, no
   * re-warm). One UPDATE with `RETURNING` — the re-warmed row is returned with no
   * re-read race.
   */
  async recordAccess(userId: string, id: string, heat: number): Promise<Memory | null> {
    const now = new Date();
    const [row] = await db
      .update(memories)
      .set({
        accessCount: sql`${memories.accessCount} + 1`,
        lastAccessedAt: now,
        heat,
        heatAt: now,
        // Recall always wins — forced to HOT, not bucketed via tierForHeat.
        tier: 'hot',
        tierChangedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(memories.id, id),
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
        ),
      )
      .returning();
    return row ? toMemory(row) : null;
  }

  /**
   * Record a recall co-activation (§08.8, #259): one owner-scoped row logging the
   * memory ids that grounded an answered ask. Write-only training signal for J4
   * (#260) — nothing reads it yet. Owner-scoped via `userId` (invariant §2.1). No
   * FK on `memoryIds` (the ids reference tombstonable memories; dangling is fine).
   * `askedAt` is injected so time-dependent logic stays testable (invariant §2.6).
   */
  async recordCoactivation(
    userId: string,
    { traceId, memoryIds, askedAt }: { traceId?: string; memoryIds: string[]; askedAt: Date },
  ): Promise<void> {
    await db.insert(recallCoactivation).values({
      userId,
      traceId: traceId ?? null,
      memoryIds,
      askedAt,
    });
  }

  /**
   * Append one ask exchange to a persisted conversation (#265, §05.9). Opens the
   * conversation on the first turn of a `sessionId` and appends on reuse — a
   * single owner-scoped upsert on the unique `(user_id, session_id)` index makes
   * "open-or-reuse" atomic (no read-then-insert race under parallel asks). Both
   * the user (question) and assistant (answer) turns are written, and
   * `last_turn_at` is bumped to `now` so the thread sorts newest-first. Owner-scoped
   * via `userId` (invariant §2.1); `now` is injected so the write is testable and
   * off the response path (invariant §2.6). A conversation tombstoned by the owner
   * is revived to `active` on a new turn (the session is being used again).
   */
  async appendTurns(
    userId: string,
    input: {
      sessionId: string;
      question: string;
      answer: string;
      citedMemoryIds: string[];
      confidenceBand: ConfidenceBand;
      now: Date;
    },
  ): Promise<void> {
    const { sessionId, question, answer, citedMemoryIds, confidenceBand, now } = input;
    // The user turn precedes the assistant turn WITHIN one exchange. Stamp the
    // assistant turn 1ms after so `ORDER BY created_at` is deterministic even
    // when both turns of an exchange share the same injected `now` (a plain tie
    // on `created_at` would leave intra-exchange order undefined). `last_turn_at`
    // tracks the later (assistant) turn.
    const assistantAt = new Date(now.getTime() + 1);
    await db.transaction(async (tx) => {
      const [conversation] = await tx
        .insert(conversations)
        .values({ userId, sessionId, status: 'active', createdAt: now, lastTurnAt: assistantAt })
        .onConflictDoUpdate({
          target: [conversations.userId, conversations.sessionId],
          set: { lastTurnAt: assistantAt, status: 'active', deletedAt: null },
        })
        .returning({ id: conversations.id });
      const conversationId = conversation!.id;
      await tx.insert(conversationTurns).values([
        { conversationId, role: 'user', content: question, citedMemoryIds: [], confidenceBand: null, createdAt: now },
        {
          conversationId,
          role: 'assistant',
          content: answer,
          citedMemoryIds,
          confidenceBand,
          createdAt: assistantAt,
        },
      ]);
    });
  }

  /**
   * Hydrate a session's persisted turns as recall context (#265, §05.9), oldest
   * first — the server copy of the thread, so a follow-up ask with empty client
   * history still answers in context. Owner-scoped: joins turns to the caller's
   * ACTIVE conversation for `sessionId`, so another user's (or a tombstoned)
   * thread returns `[]`. Returns the `{ role, content }` shape the trimmer/prompt
   * consume; citations/bands are not part of LLM context.
   */
  async getTurnsForSession(
    userId: string,
    sessionId: string,
  ): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
    const rows = await db
      .select({ role: conversationTurns.role, content: conversationTurns.content })
      .from(conversationTurns)
      .innerJoin(conversations, eq(conversationTurns.conversationId, conversations.id))
      .where(
        and(
          eq(conversations.userId, userId),
          eq(conversations.sessionId, sessionId),
          eq(conversations.status, 'active'),
        ),
      )
      .orderBy(asc(conversationTurns.createdAt));
    return rows.map((r) => ({ role: r.role as 'user' | 'assistant', content: r.content }));
  }

  /**
   * List a user's active conversations, newest-first (#265), paginated by an
   * offset-as-cursor `offset`/`limit` — the same contract as {@link listByUser}.
   * Owner-scoped via `userId`; tombstoned threads are excluded. Ordered by
   * `last_turn_at DESC` (the most recently active thread first).
   */
  async listConversations(userId: string, limit: number, offset = 0): Promise<Conversation[]> {
    const rows = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.userId, userId), eq(conversations.status, 'active')))
      .orderBy(desc(conversations.lastTurnAt), desc(conversations.id))
      .limit(limit)
      .offset(offset);
    return rows.map(toConversation);
  }

  /**
   * Fetch one conversation + its turns (oldest-first), owner-scoped (#265). A
   * missing id, one owned by another user, or a tombstoned thread all resolve to
   * `null` (the controller maps that to 404 — we never leak another user's thread,
   * the M8 isolation check). Turns may carry dangling `citedMemoryIds` pointing at
   * tombstoned memories; that is tolerated (like #259) — we return the ids as-is.
   */
  async getConversation(userId: string, id: string): Promise<ConversationDetail | null> {
    const [conversation] = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.userId, userId), eq(conversations.status, 'active')))
      .limit(1);
    if (!conversation) return null;
    const turnRows = await db
      .select()
      .from(conversationTurns)
      .where(eq(conversationTurns.conversationId, id))
      .orderBy(asc(conversationTurns.createdAt));
    return { ...toConversation(conversation), turns: turnRows.map(toConversationTurn) };
  }

  /**
   * Soft-delete a conversation the user owns (#265, §2.3): flip `status` to
   * 'tombstoned' + stamp `deleted_at`. The request path NEVER hard-deletes (the
   * audited purge job owns that). Owner-scoped: a missing thread, one owned by
   * someone else, or one already tombstoned all resolve to `false` (→ 404, and a
   * repeat delete is a no-op). Turns are retained with the tombstoned parent.
   */
  async tombstoneConversation(userId: string, id: string): Promise<boolean> {
    const now = new Date();
    const updated = await db
      .update(conversations)
      .set({ status: 'tombstoned', deletedAt: now })
      .where(and(eq(conversations.id, id), eq(conversations.userId, userId), eq(conversations.status, 'active')))
      .returning({ id: conversations.id });
    return updated.length > 0;
  }

  /**
   * J4 STRENGTHEN (§08.8, #260): for the night's co-activation rows (recall
   * co-cited memory sets, #259), bump the `memory_entities` weight on edges that
   * bind co-recalled memories to a SHARED entity — the entity two co-cited
   * memories both touch is the associative hub between them, so its edges get
   * heavier ("fire together → wire together"). One bounded increment per edge,
   * capped at {@link MAX_EDGE_WEIGHT}, stamping `weight_updated_at = now`.
   *
   * IDEMPOTENT on the night (AC2): only edges NOT already reinforced this night
   * are bumped — the guard `weight_updated_at < since` skips edges the same run
   * already stamped to `now`, so a resume-after-crash re-run of J4 never
   * double-strengthens. Owner-scoped on every predicate (invariant §2.1). `now`
   * is injected (§2.6). Returns the counts for the audit log.
   */
  async strengthenCoactivatedEdges(
    userId: string,
    sinceMs: number,
    now: Date,
  ): Promise<{ pairsExamined: number; edgesStrengthened: number }> {
    const since = new Date(sinceMs);
    // The (memory, entity) edges to bump: entities shared by ≥2 DISTINCT co-cited
    // memories within the SAME night co-activation row. `shared` computes those
    // hub entities per co-activation; we then bump every co-cited memory's edge
    // to a hub entity. The idempotency guard (`weight_updated_at < since`) keeps a
    // re-run in the same night from re-bumping an already-stamped edge.
    const bumped = await db.execute<{ memory_id: string; entity_id: string }>(sql`
      WITH cited AS (
        SELECT rc.id AS coact_id, m AS memory_id
        FROM ${recallCoactivation} rc
        CROSS JOIN LATERAL unnest(rc.memory_ids) AS m
        WHERE rc.user_id = ${userId}
          AND rc.asked_at >= ${since.toISOString()}
          AND rc.asked_at <= ${now.toISOString()}
      ),
      edges AS (
        SELECT c.coact_id, me.memory_id, me.entity_id
        FROM cited c
        JOIN ${memoryEntities} me ON me.memory_id = c.memory_id AND me.user_id = ${userId}
      ),
      shared AS (
        -- hub entities: an entity linked to ≥2 distinct co-cited memories in one row
        SELECT coact_id, entity_id
        FROM edges
        GROUP BY coact_id, entity_id
        HAVING count(DISTINCT memory_id) >= 2
      ),
      to_bump AS (
        SELECT DISTINCT e.memory_id, e.entity_id
        FROM edges e
        JOIN shared s ON s.coact_id = e.coact_id AND s.entity_id = e.entity_id
      )
      UPDATE ${memoryEntities} me
      SET weight = least(${MAX_EDGE_WEIGHT}, me.weight + ${HEBBIAN_INCREMENT}),
          weight_updated_at = ${now.toISOString()}
      FROM to_bump b
      WHERE me.memory_id = b.memory_id
        AND me.entity_id = b.entity_id
        AND me.user_id = ${userId}
        AND me.weight_updated_at < ${since.toISOString()}
      RETURNING me.memory_id, me.entity_id
    `);

    const [pairs] = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n
      FROM ${recallCoactivation} rc
      WHERE rc.user_id = ${userId}
        AND rc.asked_at >= ${since.toISOString()}
        AND rc.asked_at <= ${now.toISOString()}
    `);

    return { pairsExamined: Number(pairs?.n ?? 0), edgesStrengthened: bumped.length };
  }

  /**
   * J4 DECAY (§08.8, #260): multiplicatively cool every edge left untouched for a
   * full {@link EDGE_DECAY_AFTER_NIGHTS}-night window (from `now`) — an unused
   * association fades. Scales `weight` by {@link EDGE_DECAY_FACTOR} and re-stamps
   * `weight_updated_at = now` so the same night's re-run finds the edge freshly
   * touched and does NOT decay it twice (idempotent within the night, AC2). The
   * strengthen pass runs first, so an edge reinforced tonight is outside the decay
   * window and is spared. Owner-scoped (§2.1); `now` injected (§2.6). Returns the
   * count decayed.
   */
  async decayStaleEdges(userId: string, now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - EDGE_DECAY_AFTER_NIGHTS * 24 * 60 * 60 * 1000);
    const decayed = await db.execute<{ memory_id: string }>(sql`
      UPDATE ${memoryEntities} me
      SET weight = greatest(0, me.weight * ${EDGE_DECAY_FACTOR}),
          weight_updated_at = ${now.toISOString()}
      WHERE me.user_id = ${userId}
        AND me.weight_updated_at <= ${cutoff.toISOString()}
      RETURNING me.memory_id
    `);
    return decayed.length;
  }

  /**
   * J4 PRUNE (§08.8, #260): hard-delete edges whose weight has decayed STRICTLY
   * below {@link EDGE_PRUNE_FLOOR}. Edges are DERIVED data (rebuilt on re-encode /
   * re-earned by future co-recall), so this is the sanctioned §2.3 hard-delete
   * exception — a nightly job, never the request path, and the count is returned
   * for the audit log (like the purge job). Owner-scoped (§2.1). Idempotent: a
   * re-run finds nothing below the floor. Returns the count pruned.
   */
  async pruneEdgesBelowFloor(userId: string): Promise<number> {
    const pruned = await db.execute<{ memory_id: string }>(sql`
      DELETE FROM ${memoryEntities} me
      WHERE me.user_id = ${userId}
        AND me.weight < ${EDGE_PRUNE_FLOOR}
      RETURNING me.memory_id
    `);
    return pruned.length;
  }

  /**
   * Soft-delete (#111, ADR-0003): flip an owner's memory to `tombstoned`,
   * stamping `deleted_at = now()` and bumping `updated_at`. This is the ONLY
   * delete the request path performs — it NEVER issues a hard `DELETE` on the
   * source row. Owner-scoped via the `userId` predicate so a user can only
   * tombstone their own memory. Returns true iff a row was affected (so the
   * service can map a no-op to a 404). Already-tombstoned rows are excluded so
   * a repeat delete is a no-op (returns false), not a re-stamp.
   */
  async tombstone(userId: string, id: string): Promise<boolean> {
    const now = new Date();
    const updated = await db
      .update(memories)
      .set({ status: 'tombstoned', deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(memories.id, id),
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
        ),
      )
      .returning({ id: memories.id });
    return updated.length > 0;
  }

  /**
   * Reverse a J1 compaction merge (#203, §08.5): restore every `merged_from`
   * fragment to `active` (clearing `superseded_by` + `deleted_at` so it exits the
   * purge window) and tombstone the merged object — the exact inverse of
   * {@link persistCompactionMerge}. Owner-scoped: the merged object is looked up
   * WHERE `user_id = userId`, so another user's id returns `null` (isolation
   * invariant #110). Returns the restored fragment ids, or `null` when the id is
   * not the caller's mergeable object. Atomic: fragment-restore + merged-tombstone
   * commit together. Graph edges need no explicit repointing — the fragments'
   * `memory_entities` rows were never removed by the merge, so reactivating the
   * fragments restores their participation in the active-only graph walk, while the
   * now-tombstoned merged object drops out of it.
   */
  async reverseMerge(
    userId: string,
    mergedId: string,
  ): Promise<{ mergedId: string; restoredIds: string[] } | null> {
    return db.transaction(async (tx) => {
      const [merged] = await tx
        .select({ id: memories.id, mergedFrom: memories.mergedFrom })
        .from(memories)
        .where(and(eq(memories.id, mergedId), eq(memories.userId, userId)))
        .limit(1);
      // Not found (or not the caller's), or not a merge (no fragments to restore).
      if (!merged || merged.mergedFrom.length === 0) return null;

      const now = new Date();
      await tx
        .update(memories)
        .set({ status: 'active', supersededBy: null, deletedAt: null, updatedAt: now })
        .where(and(eq(memories.userId, userId), inArray(memories.id, merged.mergedFrom)));

      await tx
        .update(memories)
        .set({ status: 'tombstoned', deletedAt: now, updatedAt: now })
        .where(and(eq(memories.id, mergedId), eq(memories.userId, userId)));

      return { mergedId, restoredIds: merged.mergedFrom };
    });
  }

  /**
   * Reverse a J5 belief supersession (#203, §08.7): clear the tombstone +
   * `superseded_by` + `deleted_at` on a belief that J5 superseded, restoring it to
   * `active` (and out of the purge window). Owner-scoped, and guarded to only touch
   * a row that is actually a tombstoned-superseded belief (`status='tombstoned'`
   * AND `superseded_by IS NOT NULL`) — so it never accidentally un-deletes an
   * ordinary user delete. Returns the restored id, or `null` when there is no such
   * belief for this user.
   */
  async reverseSupersession(userId: string, oldBeliefId: string): Promise<{ restoredId: string } | null> {
    const now = new Date();
    const updated = await db
      .update(memories)
      .set({ status: 'active', supersededBy: null, deletedAt: null, updatedAt: now })
      .where(
        and(
          eq(memories.id, oldBeliefId),
          eq(memories.userId, userId),
          eq(memories.status, 'tombstoned'),
          isNotNull(memories.supersededBy),
        ),
      )
      .returning({ id: memories.id });
    return updated.length > 0 ? { restoredId: updated[0]!.id } : null;
  }

  /**
   * Graph doorway γ — the index fan-out (#138, ADR-0004 §05.3 γ). Populates the
   * normalized `entities` nodes + `memory_entities` edges from a memory's
   * extracted `entities[]` (#98), so the recursive-CTE walk ({@link searchByGraph})
   * has an indexed edge surface to traverse. This is the write half of the
   * doorway; `links[]` jsonb is untouched (it stays the per-row denormalized
   * view, NOT the walk surface — ADR-0004 open-Q 2).
   *
   * Idempotent (AC3), in ONE transaction:
   *  1. Upsert each entity NODE by its normalized name — `INSERT … ON CONFLICT
   *     (user_id, normalized_name) DO UPDATE` (a no-op touch of `normalized_name`)
   *     so the RETURNING clause always yields the node id whether it was just
   *     inserted or already existed. Aliases collapse onto one node (§05.3 γ
   *     dedup); the first-seen `display_name`/`role` is NOT overwritten.
   *  2. DELETE this memory's existing edges, then re-INSERT the current set. A
   *     delete+reinsert (rather than upsert-only) keeps the edge set CONSISTENT
   *     when a re-encode CHANGES the entity set — a dropped entity's stale edge
   *     goes away. Extraction is deterministic, so an unchanged set reinserts the
   *     identical rows: counts stay stable (AC3). Edge insert is `ON CONFLICT
   *     (memory_id, entity_id) DO NOTHING` to also collapse duplicate entities
   *     that normalized to the same node within a single memory.
   *
   * Normalized name = lowercase/trim of `entity.key` (already a slug from #98;
   * re-normalized defensively). Owner-scoped (#110): `userId` is stamped on both
   * the node and every edge, so another user's same-named entity is a distinct
   * node the walk never crosses. A memory whose extraction was privacy-fenced to
   * `[]` (#112) simply syncs no edges — the leading DELETE still clears any
   * previously-synced edges, so un-fencing/re-fencing stays consistent.
   */
  async syncEntityGraph(userId: string, memoryId: string, entityList: Entity[]): Promise<void> {
    // Normalize + de-dup the incoming set by normalized name (a memory may
    // mention the same entity twice under slightly different surface forms that
    // slug to the same key).
    const byName = new Map<string, Entity>();
    for (const entity of entityList) {
      const normalized = entity.key.toLowerCase().trim();
      if (!normalized) continue; // skip empty/whitespace-only keys.
      if (!byName.has(normalized)) byName.set(normalized, entity);
    }

    await db.transaction(async (tx) => {
      // Clear this memory's existing edges first so a re-encode with a CHANGED
      // entity set drops stale edges (deterministic extraction ⇒ same set ⇒
      // idempotent, AC3).
      await tx.delete(memoryEntities).where(eq(memoryEntities.memoryId, memoryId));
      if (byName.size === 0) return; // nothing to link (e.g. privacy-fenced []).

      for (const [normalized, entity] of byName) {
        // Upsert the node; DO UPDATE (a no-op re-set of the arbiter column) so
        // RETURNING always yields the id whether inserted or pre-existing.
        const [node] = await tx
          .insert(entities)
          .values({
            userId,
            normalizedName: normalized,
            displayName: entity.text,
            role: entity.role,
          })
          .onConflictDoUpdate({
            target: [entities.userId, entities.normalizedName],
            set: { normalizedName: normalized },
          })
          .returning({ id: entities.id });

        // Upsert the idempotent edge (collapses duplicate nodes within a memory).
        await tx
          .insert(memoryEntities)
          .values({ memoryId, entityId: node!.id, userId })
          .onConflictDoNothing({ target: [memoryEntities.memoryId, memoryEntities.entityId] });
      }
    });
  }

  /**
   * J1 compaction merge (#198, ADR-0008 §08.5) — ATOMIC + reversible. In ONE
   * transaction: (1) insert the merged memory (active/encoded, carrying
   * `merged_from` = the fragment ids and its union entities/tags), (2) sync the
   * merged memory's graph edges so the associative doorway points at IT, and (3)
   * tombstone every fragment with `superseded_by` → the merged id (a reversible
   * back-edge, never a hard delete). Atomicity is what makes J1 idempotent: a
   * crash mid-merge rolls back entirely, so a retry re-clusters the still-active
   * fragments cleanly rather than double-merging. `now` stamps the tombstones.
   */
  async persistCompactionMerge(
    merged: Memory,
    fragmentIds: string[],
    now: Date,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.insert(memories).values({
        id: merged.id,
        userId: merged.userId,
        type: merged.type,
        status: 'active',
        encodeState: 'encoded',
        source: merged.source,
        rawText: merged.rawText,
        text: merged.text,
        summary: merged.summary,
        heat: merged.heat,
        tier: merged.tier,
        salience: merged.salience,
        confidence: merged.confidence,
        accessCount: merged.accessCount,
        entities: merged.entities,
        tags: merged.tags,
        links: merged.links,
        provenance: merged.provenance,
        typeAttrs: merged.typeAttrs,
        version: merged.version,
        isPrivate: merged.isPrivate,
        mergedFrom: fragmentIds,
        createdAt: new Date(merged.createdAt),
        updatedAt: now,
        heatAt: now,
      });

      // Graph edges for the merged memory (union entities), inlined to stay in the
      // same transaction (mirrors syncEntityGraph's upsert-node + upsert-edge).
      const byName = new Map<string, Entity>();
      for (const entity of merged.entities) {
        const normalized = entity.key.toLowerCase().trim();
        if (normalized && !byName.has(normalized)) byName.set(normalized, entity);
      }
      for (const [normalized, entity] of byName) {
        const [node] = await tx
          .insert(entities)
          .values({ userId: merged.userId, normalizedName: normalized, displayName: entity.text, role: entity.role })
          .onConflictDoUpdate({ target: [entities.userId, entities.normalizedName], set: { normalizedName: normalized } })
          .returning({ id: entities.id });
        await tx
          .insert(memoryEntities)
          .values({ memoryId: merged.id, entityId: node!.id, userId: merged.userId })
          .onConflictDoNothing({ target: [memoryEntities.memoryId, memoryEntities.entityId] });
      }

      // Tombstone the fragments, pointing each at the surviving merged memory.
      if (fragmentIds.length > 0) {
        await tx
          .update(memories)
          .set({ status: 'tombstoned', supersededBy: merged.id, deletedAt: now, updatedAt: now })
          .where(and(eq(memories.userId, merged.userId), inArray(memories.id, fragmentIds)));
      }
    });
  }

  /**
   * Load the day's compaction candidates (#198, §08.5): a user's ACTIVE, ENCODED
   * memories created since `sinceMs`, with their embedding + mergeable fields. Rows
   * without an embedding can't be clustered by cosine, so the caller skips them.
   */
  async loadCompactionCandidates(
    userId: string,
    sinceMs: number,
  ): Promise<
    Array<{
      id: string;
      embedding: number[] | null;
      createdAtMs: number;
      type: MemoryType;
      salience: number;
      entities: Entity[];
      tags: string[];
      summary: string | null;
      text: string;
      isPrivate: boolean;
    }>
  > {
    const rows = await db
      .select({
        id: memories.id,
        embedding: memories.embedding,
        createdAt: memories.createdAt,
        type: memories.type,
        salience: memories.salience,
        entities: memories.entities,
        tags: memories.tags,
        summary: memories.summary,
        text: memories.text,
        isPrivate: memories.isPrivate,
      })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          eq(memories.encodeState, 'encoded'),
          sql`${memories.createdAt} >= ${new Date(sinceMs).toISOString()}`,
        ),
      );
    return rows.map((r) => ({
      id: r.id,
      embedding: r.embedding ?? null,
      createdAtMs: r.createdAt.getTime(),
      type: r.type as MemoryType,
      salience: r.salience,
      entities: r.entities,
      tags: r.tags,
      summary: r.summary,
      text: r.text,
      isPrivate: r.isPrivate,
    }));
  }

  /**
   * Load the objects a consolidation night CREATED and that need (re)embedding
   * (#200, §08 J3): the user's active memories created since `sinceMs` that are a
   * consolidation output — J1 compaction merges (`merged_from` non-empty) OR J2
   * abstraction roll-ups (`derived_from` non-empty, #199). A J1 merge carries a
   * fresh summary but no embedding; a J2 roll-up embeds itself at creation, so its
   * content-hash already matches and J3 skips it (idempotent). Returns the fields
   * the content-hash-cached re-embed needs.
   */
  async loadReembedCandidates(
    userId: string,
    sinceMs: number,
  ): Promise<Array<{ id: string; summary: string | null; text: string; isPrivate: boolean; contentHash: string | null }>> {
    const rows = await db
      .select({
        id: memories.id,
        summary: memories.summary,
        text: memories.text,
        isPrivate: memories.isPrivate,
        contentHash: memories.contentHash,
      })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          sql`(jsonb_array_length(${memories.mergedFrom}) > 0 OR jsonb_array_length(${memories.derivedFrom}) > 0)`,
          sql`${memories.createdAt} >= ${new Date(sinceMs).toISOString()}`,
        ),
      );
    return rows;
  }

  /**
   * Load the J2 roll-up candidates (#199, §08.6): the user's ACTIVE, ENCODED,
   * EPISODIC memories that are NOT already cited by an existing roll-up's
   * `derived_from`. Excluding already-rolled-up sources is what makes J2
   * idempotent — a re-run re-clusters only the fresh episodics and, finding no new
   * theme, creates nothing. Sources of a prior roll-up stay active (a roll-up
   * derives, it does not supersede); they're just not rolled up twice. Rows without
   * an embedding can't be theme-clustered by cosine, so the caller skips them.
   */
  async loadRollUpCandidates(
    userId: string,
  ): Promise<
    Array<{
      id: string;
      embedding: number[] | null;
      type: MemoryType;
      salience: number;
      entities: Entity[];
      tags: string[];
      summary: string | null;
      text: string;
      isPrivate: boolean;
    }>
  > {
    // The source ids already abstracted by some active roll-up — excluded below.
    const derivedRows = await db
      .select({ ids: memories.derivedFrom })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          sql`jsonb_array_length(${memories.derivedFrom}) > 0`,
        ),
      );
    const alreadyRolledUp = new Set(derivedRows.flatMap((r) => r.ids));

    const rows = await db
      .select({
        id: memories.id,
        embedding: memories.embedding,
        type: memories.type,
        salience: memories.salience,
        entities: memories.entities,
        tags: memories.tags,
        summary: memories.summary,
        text: memories.text,
        isPrivate: memories.isPrivate,
      })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          eq(memories.encodeState, 'encoded'),
          eq(memories.type, 'episodic'),
        ),
      );
    return rows
      .filter((r) => !alreadyRolledUp.has(r.id))
      .map((r) => ({
        id: r.id,
        embedding: r.embedding ?? null,
        type: r.type as MemoryType,
        salience: r.salience,
        entities: r.entities,
        tags: r.tags,
        summary: r.summary,
        text: r.text,
        isPrivate: r.isPrivate,
      }));
  }

  /**
   * Persist one J2 abstraction roll-up atomically (#199, §08.6): insert the derived
   * semantic object (with its embedding + `derived_from` citing every source + graph
   * edges for the union entities), leaving the sources ACTIVE. Unlike
   * {@link persistCompactionMerge}, this NEVER tombstones — a roll-up derives from
   * its sources, it does not supersede them, so they stay recallable. The whole
   * insert (row + graph edges) is one transaction; the embedding is passed in
   * (already computed, privacy-fenced) so no provider call happens inside the tx.
   */
  async persistRollUp(
    derived: Memory,
    sourceIds: string[],
    embedding: number[] | null,
    contentHash: string | null,
    now: Date,
  ): Promise<void> {
    // Defence-in-depth: the roll-up's whole reason to exist is to cite its sources.
    if (sourceIds.length === 0) {
      throw new Error('persistRollUp: refusing to create a roll-up with empty derived_from');
    }
    await db.transaction(async (tx) => {
      await tx.insert(memories).values({
        id: derived.id,
        userId: derived.userId,
        type: derived.type,
        status: 'active',
        encodeState: 'encoded',
        source: derived.source,
        rawText: derived.rawText,
        text: derived.text,
        summary: derived.summary,
        heat: derived.heat,
        tier: derived.tier,
        salience: derived.salience,
        confidence: derived.confidence,
        accessCount: derived.accessCount,
        entities: derived.entities,
        tags: derived.tags,
        links: derived.links,
        provenance: derived.provenance,
        typeAttrs: derived.typeAttrs,
        version: derived.version,
        isPrivate: derived.isPrivate,
        derivedFrom: sourceIds,
        ...(embedding ? { embedding, contentHash } : {}),
        createdAt: new Date(derived.createdAt),
        updatedAt: now,
        heatAt: now,
      });

      // Graph edges for the derived memory (union entities), inlined to stay in the
      // same transaction (mirrors persistCompactionMerge).
      const byName = new Map<string, Entity>();
      for (const entity of derived.entities) {
        const normalized = entity.key.toLowerCase().trim();
        if (normalized && !byName.has(normalized)) byName.set(normalized, entity);
      }
      for (const [normalized, entity] of byName) {
        const [node] = await tx
          .insert(entities)
          .values({ userId: derived.userId, normalizedName: normalized, displayName: entity.text, role: entity.role })
          .onConflictDoUpdate({ target: [entities.userId, entities.normalizedName], set: { normalizedName: normalized } })
          .returning({ id: entities.id });
        await tx
          .insert(memoryEntities)
          .values({ memoryId: derived.id, entityId: node!.id, userId: derived.userId })
          .onConflictDoNothing({ target: [memoryEntities.memoryId, memoryEntities.entityId] });
      }
    });
  }

  /**
   * Load the night's semantic beliefs (#201, §08.7): the user's ACTIVE, ENCODED,
   * SEMANTIC memories created since `sinceMs` — J2 roll-ups plus the day's semantic
   * captures. These are the "incoming" beliefs J5 reconciles against stored ones.
   * Ordered oldest-first (then by id) so the reconciliation is deterministic.
   */
  async loadNightSemanticBeliefs(
    userId: string,
    sinceMs: number,
  ): Promise<Array<{ id: string; text: string; confidence: number; createdAtMs: number; salience: number }>> {
    const rows = await db
      .select({
        id: memories.id,
        text: memories.text,
        confidence: memories.confidence,
        salience: memories.salience,
        createdAt: memories.createdAt,
      })
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.status, 'active'),
          eq(memories.encodeState, 'encoded'),
          eq(memories.type, 'semantic'),
          sql`${memories.createdAt} >= ${new Date(sinceMs).toISOString()}`,
        ),
      )
      .orderBy(memories.createdAt, memories.id);
    return rows.map((r) => ({
      id: r.id,
      text: r.text,
      confidence: r.confidence,
      salience: r.salience,
      createdAtMs: r.createdAt.getTime(),
    }));
  }

  /**
   * Find stored beliefs that CONFLICT with `beliefId` (#201, §08.7): active,
   * encoded SEMANTIC memories on the SAME subject (a shared entity via the
   * `memory_entities` overlap) that are strictly OLDER than the incoming belief
   * (`created_at < beforeMs`). Older-only keeps the reconciliation one-directional
   * (the new belief migrates against the stored ones, never the reverse) and
   * deterministic. Excludes the belief itself. DISTINCT per candidate id.
   */
  async findConflictingBeliefs(
    userId: string,
    beliefId: string,
    beforeMs: number,
  ): Promise<Array<{ id: string; text: string; confidence: number; createdAtMs: number; salience: number }>> {
    const rows = await db.execute<{
      id: string;
      text: string;
      confidence: number;
      salience: number;
      created_at: Date;
    }>(sql`
      SELECT DISTINCT ON (m.id) m.id, m.text, m.confidence, m.salience, m.created_at
      FROM ${memoryEntities} me1
      JOIN ${memoryEntities} me2 ON me2.entity_id = me1.entity_id AND me2.user_id = ${userId}
      JOIN ${memories} m ON m.id = me2.memory_id
      WHERE me1.memory_id = ${beliefId}
        AND me1.user_id = ${userId}
        AND m.user_id = ${userId}
        AND m.id <> ${beliefId}
        AND m.status = 'active'
        AND m.encode_state = 'encoded'
        AND m.type = 'semantic'
        AND m.created_at < ${new Date(beforeMs).toISOString()}
      ORDER BY m.id
    `);
    return rows
      .map((r) => ({
        id: r.id,
        text: r.text,
        confidence: Number(r.confidence),
        salience: Number(r.salience),
        createdAtMs: new Date(r.created_at).getTime(),
      }))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1));
  }

  /**
   * agree (#201, §08.7): reinforce a stored belief by bumping its salience,
   * clamped to 1. A stronger belief every time it recurs.
   */
  async reinforceBelief(beliefId: string, salienceDelta: number): Promise<void> {
    await db
      .update(memories)
      .set({ salience: sql`least(1, ${memories.salience} + ${salienceDelta})`, updatedAt: new Date() })
      .where(eq(memories.id, beliefId));
  }

  /**
   * refine (#201, §08.7): link the incoming belief to the one it elaborates by
   * appending `sourceId` to its `derived_from` — idempotent (a no-op if already
   * present), so a re-run never duplicates the edge.
   */
  async linkDerivedFrom(incomingId: string, sourceId: string): Promise<void> {
    await db
      .update(memories)
      .set({ derivedFrom: sql`${memories.derivedFrom} || ${JSON.stringify([sourceId])}::jsonb`, updatedAt: new Date() })
      .where(and(eq(memories.id, incomingId), sql`NOT (${memories.derivedFrom} @> ${JSON.stringify([sourceId])}::jsonb)`));
  }

  /**
   * contradict + margin (#201, §08.7): supersede the OLD belief — tombstone it and
   * point `superseded_by` at the surviving new belief. The SAME reversible
   * primitive as J1 compaction (tombstone + back-pointer, never a hard delete), so
   * consolidation can be undone (#203). Recall (status='active') stops returning
   * the old belief; the new one wins.
   */
  async tombstoneSuperseded(oldId: string, newId: string, now: Date): Promise<void> {
    await db
      .update(memories)
      .set({ status: 'tombstoned', supersededBy: newId, deletedAt: now, updatedAt: now })
      .where(eq(memories.id, oldId));
  }

  /**
   * contradict WITHOUT the margin (#201, §08.7): keep BOTH beliefs and tag each
   * with {@link CHANGED_VIEW_TAG} (a `tags[]` entry — no schema change) for a future
   * gentle question (§12). Idempotent — the tag is only appended when absent.
   */
  async tagChangedView(ids: [string, string], now: Date): Promise<void> {
    await db
      .update(memories)
      .set({ tags: sql`${memories.tags} || ${JSON.stringify(['CHANGED_VIEW'])}::jsonb`, updatedAt: now })
      .where(and(inArray(memories.id, ids), sql`NOT (${memories.tags} @> ${JSON.stringify(['CHANGED_VIEW'])}::jsonb)`));
  }

  /**
   * J6 miner (#202, §08.8): neglected prospective intents — commitments past their
   * soft deadline (`ttl_at < now`) that were never acted on (still `armed`, active).
   * A dropped ball worth resurfacing. Bounded, owner-scoped.
   */
  async loadNeglectedIntents(
    userId: string,
    now: Date,
  ): Promise<Array<{ memoryId: string; text: string; salience: number }>> {
    const rows = await db.execute<{ id: string; text: string; salience: number }>(sql`
      SELECT id, text, salience
      FROM ${memories}
      WHERE user_id = ${userId}
        AND type = 'prospective'
        AND status = 'active'
        AND ttl_at IS NOT NULL
        AND ttl_at < ${now.toISOString()}
        AND COALESCE(type_attrs->>'fireState', 'armed') = 'armed'
      ORDER BY salience DESC, id
    `);
    return rows.map((r) => ({ memoryId: r.id, text: r.text, salience: Number(r.salience) }));
  }

  /**
   * J6 miner (#202, §08.8): recurring themes — tags seen `minCount`+ times across
   * the user's active memories in the lookback window. Repetition is the signal of
   * a genuine theme worth a "you keep coming back to X" nudge.
   */
  async loadRecurringThemes(
    userId: string,
    sinceMs: number,
    minCount: number,
  ): Promise<Array<{ tag: string; count: number }>> {
    const rows = await db.execute<{ tag: string; count: number }>(sql`
      SELECT tag, count(*)::int AS count
      FROM ${memories} m, jsonb_array_elements_text(m.tags) AS tag
      WHERE m.user_id = ${userId}
        AND m.status = 'active'
        AND m.created_at >= ${new Date(sinceMs).toISOString()}
      GROUP BY tag
      HAVING count(*) >= ${minCount}
      ORDER BY count DESC, tag
    `);
    return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
  }

  /**
   * J6 miner (#202, §08.8): emotional patterns — tags that cluster `minCount`+ times
   * across the user's active EMOTIONAL memories in the window, with their mean
   * arousal (intensity). The sensitive class: the caller gates it behind a higher
   * threshold and digest-only routing. Arousal defaults to 0 when unset.
   */
  async loadEmotionalClusters(
    userId: string,
    sinceMs: number,
    minCount: number,
  ): Promise<Array<{ tag: string; count: number; arousal: number }>> {
    const rows = await db.execute<{ tag: string; count: number; arousal: number }>(sql`
      SELECT tag, count(*)::int AS count, COALESCE(avg((type_attrs->>'arousal')::float), 0) AS arousal
      FROM ${memories} m, jsonb_array_elements_text(m.tags) AS tag
      WHERE m.user_id = ${userId}
        AND m.status = 'active'
        AND m.type = 'emotional'
        AND m.created_at >= ${new Date(sinceMs).toISOString()}
      GROUP BY tag
      HAVING count(*) >= ${minCount}
      ORDER BY count DESC, tag
    `);
    return rows.map((r) => ({ tag: r.tag, count: Number(r.count), arousal: Number(r.arousal) }));
  }

  /**
   * Derive graph seed-entity names from a query (#248, §05.3): the user's entity
   * normalized_names that appear in the query text — a DETERMINISTIC substring
   * match, no LLM/embedding on the plan step (§05.2). Owner-scoped; names shorter
   * than 2 chars are ignored (too noisy). These names feed {@link searchByGraph}
   * so the γ doorway walks out from what the query actually mentions.
   */
  async findSeedEntities(userId: string, query: string, limit = 10): Promise<string[]> {
    const q = query.toLowerCase();
    const rows = await db.execute<{ normalized_name: string }>(sql`
      SELECT DISTINCT normalized_name
      FROM ${entities}
      WHERE user_id = ${userId}
        AND char_length(normalized_name) >= 2
        AND ${q} LIKE '%' || normalized_name || '%'
      LIMIT ${limit}
    `);
    return rows.map((r) => r.normalized_name);
  }

  /**
   * Graph doorway γ — the associative walk (#138, ADR-0004 §05.3 γ): "what
   * connects to X", recall by RELATIONSHIP not content. A recursive CTE over the
   * bipartite `memory_entities` edge table (the read half of the doorway):
   *
   *   seed entities → memory_entities → memories (hop 1)
   *                → those memories' OTHER entities → memory_entities → memories (hop 2)
   *
   * capped at `depth` (default 2, ADR-0004: recursive CTE now, Neo4j is the #20
   * graduate at >3 hops / p95>200ms). The graph is bipartite; the recursion
   * alternates entity→memory→entity→memory, and `hops` counts MEMORY arrivals
   * (a memory mentioning a seed entity is 1 hop; a memory sharing an entity with
   * a 1-hop memory is 2 hops). So two memories A, B sharing entity X are each
   * 1 hop from a seed = X, and B is reachable from A's entities within 2 hops
   * (A → X → B). We track each memory at its MINIMUM hop count.
   *
   * `graph_prox = 1 / (1 + hops)` (1-hop = 0.5, 2-hop = 0.333…): 1-hop
   * neighbours ALWAYS rank above 2-hop (AC2). Seed inclusion: the seed here is a
   * set of entity NAMES (not a memory), so there is no "own memory" to exclude —
   * every returned memory is a genuine neighbour reached THROUGH the graph, which
   * is exactly the linked set the AC is about ("two memories sharing an entity
   * are reachable from one another within 2 hops").
   *
   * EVERY hop is filtered by tenancy (`user_id = $u`, #110 leads every predicate),
   * `status = 'active'` (tombstones NEVER appear, AC2 / #111) and
   * `encode_state = 'encoded'` (matches the other doorways — a pending/encoding
   * row has no settled content). Seed names are normalized (lowercase/trim) and
   * bound as a parameterized array — never string-concatenated.
   *
   * Returns DISTINCT memories at their MIN hop as `[{ memory, score, path }]`,
   * ordered by score desc (nearest first), capped at `k`. `path` is the ordered
   * list of memory ids from the hop-1 entry to this memory (its shortest
   * discovered route), for provenance/debugging.
   */
  async searchByGraph(
    userId: string,
    seedEntities: string[],
    opts: { depth?: number },
    k: number,
  ): Promise<Array<{ memory: Memory; score: number; path: string[] }>> {
    const depth = opts.depth ?? 2;
    const seeds = [...new Set(seedEntities.map((s) => s.toLowerCase().trim()).filter(Boolean))];
    // No seeds (or all empty) → nothing to walk.
    if (seeds.length === 0) return [];

    // The recursive CTE. `walk` alternates entity→memory each recursion step;
    // `hops` is the count of memory arrivals (min tracked via DISTINCT ON below).
    // Everything user-supplied (seeds, userId, depth, k) is a bound parameter.
    //
    // Base case: seed entity nodes (this user, matching a normalized name) →
    // their memories = hop 1. Recursive case: from a memory at hop h < depth,
    // step through ITS other entities to further memories = hop h+1. We guard
    // against trivial cycles by excluding the immediate previous memory via the
    // path array (`<> ALL(path)`), which also yields a simple acyclic path.
    const rows = await db.execute<{
      id: string;
      hops: number;
      path: string[];
      arrival_weight: number;
    }>(sql`
      WITH RECURSIVE walk AS (
        -- hop 1: memories mentioning a seed entity. arrival_weight is the Hebbian
        -- weight (§08.8 J4, #260) of the edge that reached this memory — a heavier,
        -- more-often-co-recalled association.
        SELECT
          me.memory_id AS id,
          1 AS hops,
          ARRAY[me.memory_id] AS path,
          me.weight AS arrival_weight
        FROM ${entities} e
        JOIN ${memoryEntities} me ON me.entity_id = e.id AND me.user_id = ${userId}
        JOIN ${memories} m ON m.id = me.memory_id
        WHERE e.user_id = ${userId}
          AND e.normalized_name = ANY(${sql.raw('ARRAY[')}${sql.join(
            seeds.map((s) => sql`${s}`),
            sql`, `,
          )}${sql.raw(']::text[]')})
          AND m.user_id = ${userId}
          AND m.status = 'active'
          AND m.encode_state = 'encoded'
        UNION ALL
        -- hop h+1: from a memory at hop h, step to memories sharing one of ITS
        -- entities. The arrival weight is the weight of the edge stepped INTO the
        -- next memory (me2), so a heavier association ranks first among same-hop
        -- neighbours.
        SELECT
          me2.memory_id AS id,
          w.hops + 1 AS hops,
          w.path || me2.memory_id AS path,
          me2.weight AS arrival_weight
        FROM walk w
        JOIN ${memoryEntities} me1 ON me1.memory_id = w.id AND me1.user_id = ${userId}
        JOIN ${memoryEntities} me2 ON me2.entity_id = me1.entity_id AND me2.user_id = ${userId}
        JOIN ${memories} m2 ON m2.id = me2.memory_id
        WHERE w.hops < ${depth}
          AND me2.memory_id <> ALL(w.path)
          AND m2.user_id = ${userId}
          AND m2.status = 'active'
          AND m2.encode_state = 'encoded'
      )
      -- Collapse to each memory's MINIMUM hop (its nearest route); among routes at
      -- that min hop, keep the HEAVIEST-weight arrival (ORDER BY hops asc, weight
      -- desc). So proximity dominates (1-hop always above 2-hop) and edge weight
      -- orders neighbours WITHIN a hop tier (AC3).
      SELECT DISTINCT ON (id) id, hops, path, arrival_weight
      FROM walk
      ORDER BY id, hops ASC, arrival_weight DESC
    `);

    // graph_prox = 1/(1+hops), a strict function of proximity so 1-hop always
    // outranks 2-hop; the arrival weight breaks ties WITHIN a hop tier so heavier
    // (more co-recalled) associations surface first. DISTINCT ON above already
    // dedups to the min-hop/heaviest route; we re-sort here (the SQL sort was by
    // id for DISTINCT ON) and hydrate the Memory rows.
    const scored = rows
      .map((r) => ({ id: r.id, hops: Number(r.hops), path: r.path, weight: Number(r.arrival_weight) }))
      .sort((a, b) => a.hops - b.hops || b.weight - a.weight)
      .slice(0, k);
    if (scored.length === 0) return [];

    // Hydrate the memory rows owner-scoped (#110). One IN query, then re-order to
    // match the score ordering (a map keeps it O(n)).
    const ids = scored.map((s) => s.id);
    const memRows = await db
      .select()
      .from(memories)
      .where(and(eq(memories.userId, userId), inArray(memories.id, ids)));
    const byId = new Map(memRows.map((row) => [row.id, toMemory(row)]));

    return scored
      .filter((s) => byId.has(s.id))
      .map((s) => ({
        memory: byId.get(s.id)!,
        score: 1 / (1 + s.hops),
        path: s.path,
      }));
  }
}

export const memoryRepository = new MemoryRepository();
