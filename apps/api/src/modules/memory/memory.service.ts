import { createHash } from 'node:crypto';
import type {
  AskRequest,
  AskResponse,
  CaptureRequest,
  CaptureResponse,
  ConfidenceBand,
  Conversation,
  ConversationDetail,
  ImportItemError,
  ImportRequest,
  ImportResponse,
  ImportStatusResponse,
  Memory,
  MemoryType,
  MemoryTypeAttrs,
  Paginated,
  Tier,
} from '@thebrain/types';
import { computeHeat, tierForHeat } from '@thebrain/core';
import { ApiError } from '../../shared/http/api-error.js';
import { memoryRepository } from './memory.repository.js';
import { embedQueries, getEmbeddingProvider } from './embedding/index.js';
import { getLlmProvider } from './llm/index.js';
import { embedForEncode, enqueueEncode } from './encode-queue.js';
import { childObjectId, uuidv7 } from './ids.js';
import { contentIdempotencyKey, isValidImportItem } from './import.js';
import { configService } from '../../platform/config/config.service.js';
import { router } from '../../platform/model-router/index.js';
import { logger } from '../../shared/logger.js';
import { trimConversationHistory } from './conversation.js';
import { selectCitations } from './recall.js';
import { bandFor, computeConfidence } from './recall/confidence.js';
import { parseDateRange } from './recall/date-range.js';
import { type RecallRewriteDeps, applyRecallRewrite } from './recall/recall-rewrite.js';
import { type RetrievalDeps, retrieveCandidates } from './recall/retrieve.js';
import { recordRecallLatency } from './recall-latency.js';
import { WorkingSetCache } from './recall/working-set-cache.js';
import { getRerankProvider } from './rerank/index.js';

/**
 * The §05.9 working-set session cache (#206, ADR-0007 OQ2). Small + short-TTL:
 * a follow-up ask within the window reuses the session's fused set and skips the
 * keyword doorway. Latency only — a miss re-fans-out correctly. Process-local
 * (see the class's Redis revisit note).
 */
const WORKING_SET_MAX_ENTRIES = 500;
const WORKING_SET_TTL_MS = 2 * 60 * 1000; // ~2 min (ADR-0007 OQ2)
const workingSetCache = new WorkingSetCache(WORKING_SET_MAX_ENTRIES, WORKING_SET_TTL_MS);

/**
 * How relevant an evidence hit must be RELATIVE to the top hit to enter the LLM
 * context (§05.6). A neighbour scoring far below the best match is noise and must
 * not become context or a citation, so we keep only hits at ≥ this fraction of
 * the top similarity. This is a per-hit CONTEXT filter, not the answer gate — the
 * §05.6 confidence bands ({@link computeConfidence}/{@link bandFor}) decide
 * answer-vs-miss, having REPLACED the old single `RECALL_MIN_SCORE` floor (#145).
 * A relative cutoff (vs. a fixed 0.4) travels across embedding providers: it
 * keeps the top match and drops the far-behind runbook whether scores peak at
 * ~1.0 (fake, hash-based) or ~0.7 (real vectors, whose unrelated-text noise floor
 * sits ~0.33 — comfortably below the 0.45 miss band).
 */
const EVIDENCE_RELATIVE_FLOOR = 0.6;

/**
 * Production wiring for the §05.8 recall rewrite (#147). Re-warm goes through the
 * #131 on-access UPDATE; the optional summary refine is privacy-fenced (a private
 * memory is never sent to a third-party LLM/embedder — it stays a local
 * reconstruction) and re-embeds the refined summary so the vector/FTS indexes
 * track the rewrite, exactly as the encoder's write path does.
 */
const recallRewriteDeps: RecallRewriteDeps = {
  rewarm: (userId, id, heat) => memoryRepository.recordAccess(userId, id, heat),
  refine: async (memory, query) => {
    const provider = getLlmProvider();
    // The light context-fold is a REAL-LLM capability: the deterministic fake
    // can't meaningfully rewrite (it would emit junk), and a private memory must
    // never go off-box (#112). In both cases return the summary UNCHANGED, so the
    // recall re-warms only — offline/CI never mutates a stored summary.
    if (!provider.isThirdParty || memory.isPrivate) return memory.summary ?? '';
    return provider.summarize(`${memory.summary ?? memory.text}\n\nRecalled in context: ${query}`);
  },
  persistSummary: (id, summary, cause) => memoryRepository.setSummaryWithProvenance(id, summary, cause),
  reEmbed: async (memory, summary) => {
    // Embed the refined summary (privacy-fenced); persist vector + content hash.
    const vector = await embedForEncode(getEmbeddingProvider(), {
      isPrivate: memory.isPrivate,
      text: summary,
    });
    if (vector) {
      await memoryRepository.setEmbedding(memory.id, vector, createHash('sha256').update(summary).digest('hex'));
    }
  },
};

/**
 * Production wiring for the §05 retrieval front-end (the recall state machine).
 * The doorway runners are the repository's owner-scoped searches; the reranker is
 * privacy-fenced — a private summary is never handed to a third-party reranker, so
 * a fenced candidate keeps its RRF + δ·heat order (no cross-encoder boost) instead.
 */
function retrievalDeps(userId: string): RetrievalDeps {
  return {
    vector: (queryVec, k) => memoryRepository.searchByVector(userId, queryVec, k),
    keyword: async (query, k) =>
      (await memoryRepository.searchByKeyword(userId, query, k)).map((h) => ({ memory: h.memory, score: h.score })),
    // Graph (γ) doorway (#248): deterministic on-box seed derivation + the
    // recursive-CTE associative walk, both owner-scoped. No LLM/embedding here.
    deriveSeedEntities: (query) => memoryRepository.findSeedEntities(userId, query),
    graph: async (seeds, depth, k) =>
      (await memoryRepository.searchByGraph(userId, seeds, { depth }, k)).map((h) => ({ memory: h.memory, score: h.score })),
    // Temporal (δ) doorway (#249): the owner-scoped B-tree range scan. It returns
    // time-ordered rows with NO score (searchByTimeRange), so assign a recency-RANK
    // score here — the earliest returned row (position 0, oldest) ranks highest —
    // purely so RRF fusion has a stable per-list ordering. Heat is δ≈0 for temporal
    // asks (planner), so window position, not warmth, drives this list's order.
    temporal: async (range, k) => {
      const rows = await memoryRepository.searchByTimeRange(userId, range, k);
      return rows.map((r, i) => ({ memory: r.memory, score: rows.length - i }));
    },
    // Deterministic NL date-range parser (no LLM/embed). tz defaults to UTC — the
    // service has no per-request tz plumbing yet; the parser accepts one for tests.
    parseDateRange: (query, now) => parseDateRange(query, now),
    rerank: async (query, docs) => {
      const provider = getRerankProvider();
      const usable = provider.isThirdParty ? docs.filter((d) => !d.isPrivate) : docs;
      if (usable.length === 0) return new Map<string, number>();
      const scores = await provider.rerank(query, usable.map((d) => ({ objectId: d.objectId, text: d.text })));
      return new Map(scores.map((s) => [s.objectId, s.score]));
    },
  };
}

/**
 * Fire the §05.8 recall rewrite fire-and-forget — AFTER the answer has been
 * composed, so it NEVER counts against the response latency (§05.8/§05.9). Errors
 * are logged, never surfaced to the caller: a failed re-warm must not fail a
 * recall that already produced a good answer.
 */
function fireRecallRewrite(userId: string, query: string, cited: Memory[]): void {
  if (cited.length === 0) return;
  void applyRecallRewrite(recallRewriteDeps, { userId, query, cited }).catch((err) => {
    logger.error({ err, userId, event: 'recall.rewrite-failed' }, 'post-recall rewrite failed');
  });
}

/**
 * Record the §08.8 recall co-activation fire-and-forget (#259): log which cited
 * memory ids grounded THIS answer, the write-only training signal for J4 (#260)
 * Hebbian link strengthening. Only a genuine co-activation is logged — 2+ cited
 * ids (a single citation co-activates with nothing, so we skip it). Runs AFTER
 * the answer is composed and NEVER blocks or fails the response: a logging error
 * is swallowed, exactly like {@link fireRecallRewrite}. `askedAt` is injected so
 * the write is testable and off the response path.
 */
function fireCoactivationLog(userId: string, memoryIds: string[], askedAt: Date): void {
  if (memoryIds.length < 2) return;
  void memoryRepository.recordCoactivation(userId, { memoryIds, askedAt }).catch((err) => {
    logger.error({ err, userId, event: 'recall.coactivation-failed' }, 'co-activation log failed');
  });
}

/**
 * Persist this ask exchange to the durable conversation thread (#265, §05.9)
 * fire-and-forget, AFTER the answer is composed — so appending the question +
 * answer turns NEVER counts against response latency, mirroring
 * {@link fireCoactivationLog}. A logging/DB error is swallowed: a failed persist
 * must not fail a recall that already produced a good answer. Only fires when the
 * request carried a `sessionId` (the thread correlator, #206) — anonymous/legacy
 * asks without one keep their client-supplied history and persist nothing.
 * `now` is injected so the write is off the response path and testable (§2.6).
 * Rows stay on-box (Postgres): turn text may derive from private memories but is
 * never sent to a third-party provider, so the privacy fence (§2.2) is not
 * implicated.
 */
function fireConversationPersist(
  userId: string,
  input: { sessionId: string; question: string; answer: string; citedMemoryIds: string[]; confidenceBand: ConfidenceBand; now: Date },
): void {
  void memoryRepository.appendTurns(userId, input).catch((err) => {
    logger.error({ err, userId, event: 'recall.conversation-persist-failed' }, 'conversation persist failed');
  });
}

/**
 * A sensible default `typeAttrs` payload for a freshly captured memory of the
 * given type (§ 11.7). Fields the encoder cannot yet know are left out;
 * required fields get neutral defaults so downstream stages have a stable shape.
 */
function defaultTypeAttrs(type: MemoryType): MemoryTypeAttrs {
  switch (type) {
    case 'episodic':
      return { participants: [] };
    case 'prospective':
      return { fireState: 'armed' };
    case 'semantic':
      return { sourceMemoryIds: [] };
    case 'emotional':
      return { valence: 0, arousal: 0 };
    case 'procedural':
      return { steps: [] };
  }
}

/**
 * Build the durable `source: 'import'` memory for one import item (#63). Mirrors
 * capture's construction (encode fills the structured fields later) but honours
 * the item's optional type/tags/createdAt. Visibility starts active; encode is
 * pending until the async worker runs.
 */
function buildImportMemory(userId: string, item: ImportRequest[number], now: string): Memory {
  const type: MemoryType = item.type ?? 'episodic';
  const createdAt = item.createdAt ?? now;
  const salience = 0.5;
  const confidence = 0.7;
  const heat = computeHeat({ type, lastAccessedMsAgo: 0, accessCount: 0, salience });
  // Each import item is its own capture (#102): stamp a UUIDv7 parent_capture and
  // use the deterministic index-0 child id, so an imported note can also split.
  const parentCapture = uuidv7(new Date(createdAt));
  return {
    id: childObjectId(parentCapture, 0),
    userId,
    parentCapture,
    originText: item.text,
    type,
    status: 'active',
    encodeState: 'pending',
    source: 'import',
    rawText: item.text,
    text: item.text,
    summary: null,
    heat,
    tier: tierForHeat(heat),
    salience,
    confidence,
    accessCount: 0,
    entities: [],
    tags: item.tags ?? [],
    links: [],
    rawRef: null,
    ttlAt: null,
    deletedAt: null,
    provenance: { origin: { source: 'import', at: createdAt }, history: [] },
    typeAttrs: defaultTypeAttrs(type),
    version: 1,
    // Not yet encoded (#103): 0 is strictly < CURRENT_ENCODER_VERSION, so the
    // encoder stamps the real version when it marks this row `encoded`.
    encoderVersion: 0,
    isPrivate: false,
    createdAt,
    updatedAt: now,
    lastAccessedAt: null,
    heatAt: null,
    tierChangedAt: null,
  };
}

/**
 * Decode an offset-as-cursor token → a non-negative integer offset. A missing,
 * empty, or non-numeric cursor (and any negative value) is treated as the first
 * page (offset 0), so a malformed cursor can never skip or rewind the list.
 */
function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  const offset = Number.parseInt(cursor, 10);
  return Number.isInteger(offset) && offset > 0 ? offset : 0;
}

/** Postgres unique-constraint violation (SQLSTATE 23505). */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

/**
 * The memory service threads the four verbs through one substrate. Capture is
 * the real write path: it performs ONLY the durable row insert and ACKs — no
 * transcription/embedding/LLM work runs here. The controller then hands the
 * committed row off to the async encode seam (`enqueueEncode`), which advances
 * `encodeState` after the response is sent ("write is instant, thinking is
 * async" — deep-dive § 04).
 */
export const memoryService = {
  /**
   * CAPTURE — durable write + idempotent ACK. If a row already exists for this
   * `(userId, idempotencyKey)` pair, returns that existing `memoryId` (retries
   * are safe — no duplicate row, no error). Returns `enqueue: true` only when a
   * brand-new row was written, so the controller knows whether to kick the
   * encoder.
   */
  async capture(
    userId: string,
    input: CaptureRequest,
  ): Promise<CaptureResponse & { enqueue: boolean }> {
    // Idempotency: a retry with the same key resolves to the existing row.
    const existing = await memoryRepository.findByIdempotencyKey(userId, input.idempotencyKey);
    if (existing) {
      return { memoryId: existing.id, accepted: true, enqueue: false };
    }

    const nowDate = new Date();
    const now = nowDate.toISOString();
    const capturedAt = input.capturedAt ?? now;
    const salience = 0.6; // a real encoder infers this; fixed for the stub.
    const confidence = 0.7; // trustworthiness; the encoder refines this later.
    // Provisional capture-time default; the async encoder's #96 classifier stage
    // replaces this with the real 5-type classification (episodic/semantic/
    // prospective/emotional/procedural) before the row lands `encoded`.
    const type: Memory['type'] = 'episodic';
    const heat = computeHeat({ type, lastAccessedMsAgo: 0, accessCount: 1, salience });

    // Multi-object split (#102, §04.5, ADR-0001 §3): stamp a UUIDv7 `parent_capture`
    // ONCE, at capture. This row is object index 0 of the capture, so its id is the
    // deterministic `uuid5(parent_capture, 0)` — a replay/backfill re-derives the
    // SAME id. `origin_text` (the raw capture) is retained on this and every sibling
    // the encoder later splits off, so recall can always reconstruct context. A
    // single-object capture (N=1) is just this row; the encoder's split stage adds
    // siblings (indices 1..N-1) only when the capture yields more than one object.
    const parentCapture = uuidv7(nowDate);

    const memory: Memory = {
      id: childObjectId(parentCapture, 0),
      userId,
      parentCapture,
      originText: input.text,
      type,
      // Visibility starts active; the encode pipeline has not yet run.
      status: 'active',
      encodeState: 'pending',
      source: input.source,
      rawText: input.text,
      text: input.text,
      // The encoder will fill the structured summary; null until then.
      summary: null,
      heat,
      tier: tierForHeat(heat),
      salience,
      confidence,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      // Provenance origin is set at capture; history accrues on each rewrite.
      provenance: {
        origin: { source: input.source, at: capturedAt },
        history: [],
      },
      // A default per-type payload so downstream stages have a stable shape.
      typeAttrs: defaultTypeAttrs(type),
      version: 1,
      // Not yet encoded (#103): 0 < CURRENT_ENCODER_VERSION, stamped at encode.
      encoderVersion: 0,
      isPrivate: input.isPrivate ?? false,
      createdAt: capturedAt,
      updatedAt: now,
      lastAccessedAt: null,
      // Heat metadata stamped only on the on-access re-warm / scheduled job (#131).
      heatAt: null,
      tierChangedAt: null,
    };

    try {
      await memoryRepository.insert(memory, input.idempotencyKey);
    } catch (error) {
      // Concurrent retry: both requests passed the lookup, the unique
      // (user_id, idempotency_key) index rejected the loser. Resolve to the
      // winner's row instead of surfacing the conflict.
      if (isUniqueViolation(error)) {
        const winner = await memoryRepository.findByIdempotencyKey(userId, input.idempotencyKey);
        if (winner) return { memoryId: winner.id, accepted: true, enqueue: false };
      }
      throw error;
    }
    // §05.9: a new memory may belong in an active working set → drop this user's
    // cached sessions so the next ask re-fans-out and can surface it (#206).
    workingSetCache.invalidateUser(userId);
    return { memoryId: memory.id, accepted: true, enqueue: true };
  },

  /**
   * IMPORT (#63) — bulk-ingest existing notes as `source: 'import'` memories.
   * Partial success: empty-text items are rejected per-item (reported in
   * `errors`) while valid ones import. Idempotent per item — the content-hash
   * idempotency key means re-importing the same text+createdAt resolves to the
   * existing row instead of duplicating (reusing capture's unique-index dedup).
   * Each newly-created memory is queued for async encoding; a batch record tracks
   * progress. The whole request is rate-limited upstream (route middleware).
   */
  async importMemories(userId: string, items: ImportRequest): Promise<ImportResponse> {
    const errors: ImportItemError[] = [];
    const valid: { item: ImportRequest[number]; index: number }[] = [];
    items.forEach((item, index) => {
      if (isValidImportItem(item)) valid.push({ item, index });
      else errors.push({ index, error: 'text is empty' });
    });

    const batchId = await memoryRepository.createImportBatch(userId, valid.length, errors.length);
    const now = new Date().toISOString();
    const ids: string[] = [];

    for (const { item } of valid) {
      const idempotencyKey = contentIdempotencyKey(item.text, item.createdAt);
      const existing = await memoryRepository.findByIdempotencyKey(userId, idempotencyKey);
      if (existing) {
        // Idempotent hit — the same text+createdAt already imported. No duplicate.
        ids.push(existing.id);
        continue;
      }
      const memory = buildImportMemory(userId, item, now);
      try {
        await memoryRepository.insert(memory, idempotencyKey, batchId);
        ids.push(memory.id);
        enqueueEncode(memory.id, userId);
      } catch (error) {
        // Concurrent duplicate within/across requests: the unique index rejected
        // the loser; resolve to the winner rather than surfacing the conflict.
        if (isUniqueViolation(error)) {
          const winner = await memoryRepository.findByIdempotencyKey(userId, idempotencyKey);
          if (winner) {
            ids.push(winner.id);
            continue;
          }
        }
        throw error;
      }
    }

    // New memories may belong in an active working set → invalidate (§05.9, #206).
    if (ids.length > 0) workingSetCache.invalidateUser(userId);
    logger.info({ userId, batchId, accepted: valid.length, rejected: errors.length }, 'bulk import');
    return { batchId, accepted: valid.length, rejected: errors.length, ids, errors };
  },

  /**
   * IMPORT STATUS (#63) — encode progress for one batch, owner-scoped. 404 when
   * the batch id isn't the caller's. Reports the batch's accepted/rejected totals
   * plus a live count of its memories by encode state.
   */
  async getImportStatus(userId: string, batchId: string): Promise<ImportStatusResponse> {
    const batch = await memoryRepository.getImportBatch(userId, batchId);
    if (!batch) throw ApiError.notFound('Import batch not found');
    const progress = await memoryRepository.importBatchProgress(userId, batchId);
    return { batchId, accepted: batch.accepted, rejected: batch.rejected, ...progress };
  },

  /**
   * CAPTURE VOICE (#6) — durable write for an audio upload + idempotent ACK.
   * Same idempotency contract as `capture`: a retry with the same key resolves
   * to the existing row without error. Returns `enqueue: true` only when a new
   * row was written, so the controller knows whether to start the async STT +
   * embed pipeline. The `text` placeholder (`'[transcribing…]'`) is replaced
   * by `runVoiceEncode` once STT completes.
   *
   * Text-only storage (#46): the durable write stores no blob reference; the
   * audio path is owned solely by the encode seam, which transcribes then
   * deletes the temp file.
   */
  async captureVoice(
    userId: string,
    idempotencyKey: string,
    isPrivate = false,
  ): Promise<CaptureResponse & { enqueue: boolean }> {
    const existing = await memoryRepository.findByIdempotencyKey(userId, idempotencyKey);
    if (existing) {
      return { memoryId: existing.id, accepted: true, enqueue: false };
    }

    const nowDate = new Date();
    const now = nowDate.toISOString();
    const salience = 0.6;
    const confidence = 0.7;
    // Provisional capture-time default; the async voice encoder's #96 classifier
    // stage replaces this with the real 5-type classification once the transcript
    // is in hand, before the row lands `encoded`.
    const type: Memory['type'] = 'episodic';
    const heat = computeHeat({ type, lastAccessedMsAgo: 0, accessCount: 1, salience });

    // Multi-object split (#102): stamp the parent_capture + index-0 child id now.
    // `origin_text` is unknown until STT runs, so it is filled by runVoiceEncode
    // off the fresh transcript (the split there fans out any siblings).
    const parentCapture = uuidv7(nowDate);

    const memory: Memory = {
      id: childObjectId(parentCapture, 0),
      userId,
      parentCapture,
      originText: null,
      type,
      status: 'active',
      encodeState: 'pending',
      source: 'voice',
      rawText: '[audio]',
      // Placeholder: the real transcript will be written by runVoiceEncode.
      text: '[transcribing…]',
      summary: null,
      heat,
      tier: tierForHeat(heat),
      salience,
      confidence,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      // Text-only storage (#46): the audio blob is never persisted — the temp
      // upload is transcribed then discarded by runVoiceEncode. `rawRef` is
      // reserved (always null) until object storage returns.
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      provenance: { origin: { source: 'voice', at: now }, history: [] },
      typeAttrs: { participants: [] },
      version: 1,
      // Not yet encoded (#103): 0 < CURRENT_ENCODER_VERSION, stamped at encode.
      encoderVersion: 0,
      // The caller may mark a voice capture private (#207); the privacy fence
      // (#112) then applies at encode exactly as for text — a private transcript
      // is never sent to a third-party model.
      isPrivate,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      // Heat metadata stamped only on the on-access re-warm / scheduled job (#131).
      heatAt: null,
      tierChangedAt: null,
    };

    try {
      await memoryRepository.insert(memory, idempotencyKey);
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = await memoryRepository.findByIdempotencyKey(userId, idempotencyKey);
        if (winner) return { memoryId: winner.id, accepted: true, enqueue: false };
      }
      throw error;
    }
    return { memoryId: memory.id, accepted: true, enqueue: true };
  },

  /**
   * REMEMBER — the user's working set, hottest first, paginated.
   *
   * Offset-as-cursor: the `cursor` is a stringified non-negative integer offset
   * ("20", "40", …); the first page passes no cursor (offset 0). To compute
   * `nextCursor` reliably we fetch `limit + 1` rows — if more than `limit` came
   * back there's another page, so we trim to `limit` and hand back the next
   * offset; otherwise we've reached the end and return `null` (no spinner loop).
   *
   * Optional browse filters (#56) — free-text `q` plus exact `tier`/`type` —
   * are threaded straight through to the repository, which composes them as
   * AND. The nextCursor arithmetic is unchanged: it operates on the FILTERED
   * result set.
   */
  async list(
    userId: string,
    limit: number,
    cursor?: string,
    filters: { q?: string; tier?: Tier; type?: MemoryType } = {},
  ): Promise<Paginated<Memory>> {
    const offset = decodeCursor(cursor);
    const rows = await memoryRepository.listByUser(userId, limit + 1, offset, filters);
    if (rows.length > limit) {
      return { items: rows.slice(0, limit), nextCursor: String(offset + limit) };
    }
    return { items: rows, nextCursor: null };
  },

  /**
   * GET ONE (#53) — fetch a single memory by id, owner-scoped. Returns the full
   * `Memory` only when it belongs to `userId`. A missing row OR a row owned by
   * someone else resolves to `null` (the controller maps that to 404, never
   * 403 — we never leak the existence of another user's memory).
   */
  async getById(userId: string, id: string): Promise<Memory | null> {
    // Owner-scoping is structural (#110): `findById` requires `userId` and
    // filters by it in the query, so a row owned by someone else (or a missing
    // one) already resolves to null — no convention check needed here.
    const memory = await memoryRepository.findById(userId, id);
    if (!memory) return null;
    // Tombstone-aware (#111): a soft-deleted memory reads as absent to the
    // owner — the same 404 as a never-existing id (the row is retained for the
    // audited purge job, but the request path must not surface it). A tombstone
    // is NOT re-warmed — we return before touching the heat metadata below.
    if (memory.status !== 'active') return null;

    // Recall re-warm (#131, ADR-0003 §06.3): a `getById` IS a recall, so do the
    // one cheap synchronous thing — recompute heat as if just accessed
    // (`lastAccessedMsAgo: 0`, `accessCount + 1`) and re-warm straight to HOT.
    // The recomputed heat feeds the materialized column; the tier is forced to
    // HOT by `recordAccess` (recall bypasses the bands). We return the re-warmed
    // row so the caller sees the bump/tier/timestamps in one round-trip; if the
    // row vanished between read and update (a concurrent tombstone) `recordAccess`
    // returns null and we fall back to the pre-warm view.
    const heat = computeHeat({
      type: memory.type,
      lastAccessedMsAgo: 0,
      accessCount: memory.accessCount + 1,
      salience: memory.salience,
    });
    const rewarmed = await memoryRepository.recordAccess(userId, id, heat);
    return rewarmed ?? memory;
  },

  /**
   * DELETE (#111, ADR-0003) — soft-delete a memory the user owns. Sets
   * `status='tombstoned'` + `deleted_at=now()` and retains the source row; the
   * request path NEVER hard-deletes. Owner-scoped: a missing memory, one owned
   * by someone else, or one already tombstoned all resolve to `false` (the
   * controller maps that to 404 — we never leak another user's memory, and a
   * repeat delete is idempotent). Returns `true` when a live row was tombstoned.
   *
   * Hard removal is the exclusive job of the audited purge worker
   * (`purge-queue.ts`), after the retention window — never from here.
   */
  async deleteMemory(userId: string, id: string): Promise<boolean> {
    return memoryRepository.tombstone(userId, id);
  },

  /**
   * LIST CONVERSATIONS (#265, §05.9) — the user's persisted ask threads, newest
   * (most-recently-active) first, paginated. Offset-as-cursor exactly like
   * {@link list}: fetch `limit + 1` to compute `nextCursor` without a count.
   * Owner-scoped via the repository; tombstoned threads are excluded.
   */
  async listConversations(userId: string, limit: number, cursor?: string): Promise<Paginated<Conversation>> {
    const offset = decodeCursor(cursor);
    const rows = await memoryRepository.listConversations(userId, limit + 1, offset);
    if (rows.length > limit) {
      return { items: rows.slice(0, limit), nextCursor: String(offset + limit) };
    }
    return { items: rows, nextCursor: null };
  },

  /**
   * GET CONVERSATION (#265) — one thread + its turns (oldest-first), owner-scoped.
   * A missing id, one owned by another user, or a tombstoned thread all resolve
   * to `null` (controller → 404; we never leak another user's thread — the M8
   * isolation check). Turns may carry dangling cited ids (tombstoned memories);
   * tolerated like #259.
   */
  async getConversation(userId: string, id: string): Promise<ConversationDetail | null> {
    return memoryRepository.getConversation(userId, id);
  },

  /**
   * DELETE CONVERSATION (#265, §2.3) — soft-delete a thread the user owns. Sets
   * status='tombstoned' + deleted_at; the request path NEVER hard-deletes.
   * Owner-scoped: a missing/foreign/already-tombstoned thread resolves to
   * `false` (→ 404, and a repeat delete is idempotent). Returns `true` when a
   * live thread was tombstoned.
   */
  async deleteConversation(userId: string, id: string): Promise<boolean> {
    return memoryRepository.tombstoneConversation(userId, id);
  },

  /**
   * Reverse a J1 compaction merge (#203, §08.5) — the inverse of consolidation.
   * Restores the merged fragments to active + recallable and tombstones the merged
   * object. Owner-scoped (the repository bakes in `WHERE user_id`), so a user can
   * only reverse their own merge. Returns the restored fragment ids, or `null`
   * when `mergedId` is not a mergeable object owned by the caller (→ 404).
   */
  async reverseMerge(userId: string, mergedId: string): Promise<{ mergedId: string; restoredIds: string[] } | null> {
    return memoryRepository.reverseMerge(userId, mergedId);
  },

  /**
   * Reverse a J5 belief supersession (#203, §08.7): restore a superseded belief to
   * active. Owner-scoped. Returns the restored id, or `null` when there is no
   * tombstoned-superseded belief with that id for the caller (→ 404).
   */
  async reverseSupersession(userId: string, oldBeliefId: string): Promise<{ restoredId: string } | null> {
    return memoryRepository.reverseSupersession(userId, oldBeliefId);
  },

  /**
   * ASK — the single Recall agent (§ 13.5): embed the query, ANN top-k over
   * pgvector, hand the hits to a fast LLM, and return a GROUNDED answer with
   * citations to the source memories + a calibrated confidence.
   *
   * Citations are never fakeable: every citation points at a real retrieved
   * memory id, and the answer is composed ONLY from those hits. If nothing is
   * close enough, we return low confidence with empty citations — never invent.
   */
  async ask(userId: string, input: AskRequest): Promise<AskResponse> {
    // §13.2 crit 2 (#308): time the SYNCHRONOUS recall retrieval — embed →
    // doorway fan-out → RRF fusion → rerank — for the HOT sub-200ms exit gate.
    // A perf measurement (like `capture` at memory.controller.ts:19), NOT domain
    // time logic, so `performance.now()` is correct and no `now` is threaded
    // (invariant §2.6/M10 is about injected DOMAIN time). The strong-model
    // grounded reconstruction and the async recall-rewrite are excluded.
    const retrievalStartedAt = performance.now();
    const embedder = getEmbeddingProvider();
    // Embed as a QUERY, not as a document: an asymmetric retrieval model puts
    // the two in different places, and embedding the question as though it were
    // a memory silently depresses cosine against the whole corpus.
    const [queryVec] = await embedQueries(embedder, [input.query]);
    // The request instant — threaded into the temporal doorway's date-range parser
    // (invariant §2.6: the parser is pure of the wall clock; `now` is injected here).
    const now = new Date();

    // §05.2–05.4: classify → fan out the planned doorways under budget → fuse
    // (RRF) → rerank. This is the recall state machine (previously `ask()` opened
    // only the vector doorway); the multi-doorway fusion is the graph/keyword win
    // (#148). `topCosine`/`secondCosine` are the vector-cosine confidence signals,
    // kept separate from the rerank ordering so the §05.6 miss band stays calibrated.
    // §05.9 working-set cache (#206): on a follow-up within the same session +
    // TTL, reuse the cached fused set (skips the keyword doorway). A miss re-fans
    // out identically. `now` injected implicitly via Date — this is not
    // time-dependent logic under test (the cache class is tested with a fixed clock).
    const cached = input.sessionId ? (workingSetCache.get(input.sessionId, Date.now()) ?? undefined) : undefined;

    const { hits: retrieved, topCosine, secondCosine, workingSet } = await retrieveCandidates(retrievalDeps(userId), {
      query: input.query,
      queryVec: queryVec ?? null,
      limit: input.limit,
      cached,
      now,
    });

    // Record the synchronous recall latency (#308) BEFORE the confidence bands /
    // strong-model reconstruction — this captures embed+fan-out+RRF+rerank for
    // ALL confidence bands, including the honest-miss early return below.
    recordRecallLatency(performance.now() - retrievalStartedAt);

    // Refresh the session's working set for the next follow-up.
    if (input.sessionId) workingSetCache.set(input.sessionId, userId, workingSet, Date.now());

    const topScore = topCosine;
    const secondScore = secondCosine;

    // §05.6 confidence bands (#145) — the honesty gate that REPLACED the single
    // `RECALL_MIN_SCORE` floor. Computed from the vector-cosine signals (retrieval
    // ordering now spans multiple doorways, but the miss gate stays calibrated on
    // cosine — folding a cross-doorway AGREEMENT signal in is a separate eval-gated
    // change, so agreement stays 1 here):
    //   - margin: the gap from the top hit to #2 (clear separation ⇒ confident);
    //   - coverage: the top similarity — does the closest memory actually cover
    //     the ask? A necessary condition, so an unrelated query (top ~noise)
    //     lands below the 0.45 miss band and reports honestly.
    const confidence = computeConfidence({
      agreement: 1,
      margin: Math.max(0, topScore - secondScore),
      coverage: topScore,
    });

    // §05.6 bands are operator-tunable at runtime (#254): the DB override wins
    // over CONFIDENCE_ANSWER/CONFIDENCE_MISS, cached with a short TTL so a change
    // lands without a restart. `now` is the injected request instant (M10).
    const confidenceBands = await configService.get('recall.confidenceBands', now);

    // Below the miss band → don't fabricate; report an honest miss with NO
    // citations (subsumes #67), never calling the LLM. Floor the reported value
    // so a miss never looks confident.
    if (bandFor(confidence, confidenceBands) === 'miss') {
      return {
        answer: `I don't have a memory about "${input.query}".`,
        confidence: Math.max(0, Math.min(0.1, topScore)),
        citations: [],
      };
    }

    // Answer / hedge band: keep only hits comparably relevant to the top match as
    // grounding context; far-behind neighbours are noise (would be mis-cited). The
    // relative floor now runs on the RERANK score scale (retrieved is ordered by
    // the fused+reranked `final`), so the cutoff tracks whatever the top hit scores.
    const topHitScore = retrieved[0]?.score ?? 0;
    const evidenceFloor = topHitScore * EVIDENCE_RELATIVE_FLOOR;
    const hits = retrieved.filter((h) => h.score >= evidenceFloor);

    // Privacy fence (§ 13.7): private memories are NEVER sent to a third-party
    // model. Strip them from the LLM context before the call. They may still
    // surface as citations if they were retrieved (the user can see their own
    // memories), but the model never sees their text.
    const publicHits = hits.filter((h) => !h.memory.isPrivate);

    // Multi-turn context (#55, #265): trim prior turns to the last N within a
    // token budget. This is the user's OWN prior Q&A text — it never contains
    // other memories' text and never bypasses the privacy fence above (private
    // memories are already excluded from `publicHits`). History is context only;
    // citations still come ONLY from `publicHits`.
    //
    // §05.9 server-side hydration (#265): when the request carries a known
    // `sessionId` but no/short client history, the SERVER copy of the thread
    // wins — hydrate the persisted turns so a follow-up ask with empty client
    // history still answers in context. A client that DOES supply history keeps
    // it (anonymous/legacy callers, and clients that hold their own transcript).
    // Owner-scoped (the repository bakes in `WHERE user_id`), so another user's
    // session id hydrates nothing.
    const clientHistory = input.conversationHistory ?? [];
    const rawHistory =
      input.sessionId && clientHistory.length === 0
        ? await memoryRepository.getTurnsForSession(userId, input.sessionId)
        : clientHistory;
    const history = trimConversationHistory(rawHistory);

    // Ground the answer in the public (non-private) retrieved memories only.
    // Recall routes through the STRONG class (ADR-0002 §12): it runs per query,
    // not per capture, so it earns the capable model — and the router adds
    // per-user cost/budget (#106/#107) via the threaded `userId`. Same `answer`
    // seam underneath, so the returned `{ answer, usedIds }` shape is unchanged.
    const { answer, usedIds } = await router.complete({
      class: 'strong',
      query: input.query,
      contexts: publicHits.map((h) => ({ id: h.memory.id, text: h.memory.text })),
      history,
      userId,
    });

    // Cite ONLY the public memories the answer was grounded in. An empty
    // `usedIds` means the LLM grounded its answer in nothing — a "don't know" —
    // so `selectCitations` returns [] (no stray-citation fallback; #67/#48).
    const citationHits = selectCitations(publicHits, usedIds);

    // A grounded "don't know" (citations dropped) must read as a miss: floor
    // confidence to the same ceiling as the no-hits branch above rather than
    // report the top similarity, so an ungrounded answer never looks confident.
    if (citationHits.length === 0) {
      return {
        answer,
        confidence: Math.max(0, Math.min(0.1, topScore)),
        citations: [],
      };
    }

    // §05.8 recall is a rewrite: fire-and-forget AFTER the answer is ready, so
    // the re-warm (+ optional summary refine) never counts against latency. A
    // recall that grounded in ≥1 memory re-warms exactly those cited memories.
    fireRecallRewrite(userId, input.query, citationHits.map((h) => h.memory));

    // §08.8 co-activation log (#259): record the cited (post-verifier) ids that
    // GROUNDED this answer as the J4 training signal — fire-and-forget, off the
    // response path. Uses `now` (the request instant) as `askedAt`. Skips solo
    // citations (a single id co-activates with nothing).
    fireCoactivationLog(userId, citationHits.map((h) => h.memory.id), now);

    // §05.9 durable conversation (#265): persist the question + answer turns to
    // the session's thread — fire-and-forget, AFTER the answer, off the latency
    // path (like the co-activation log). Only when the request carried a
    // `sessionId` (the thread correlator, #206). Records the cited ids + the
    // §05.6 confidence band on the assistant turn.
    if (input.sessionId) {
      fireConversationPersist(userId, {
        sessionId: input.sessionId,
        question: input.query,
        answer,
        citedMemoryIds: citationHits.map((h) => h.memory.id),
        confidenceBand: bandFor(confidence),
        now,
      });
    }

    return {
      answer,
      // Report the §05.6 confidence (answer/hedge band); already clamped to [0, 1].
      confidence,
      citations: citationHits.map(({ memory: m, score }) => ({
        memory: {
          id: m.id,
          type: m.type,
          tier: m.tier,
          heat: m.heat,
          text: m.text,
          summary: m.summary,
          confidence: m.confidence,
          tags: m.tags,
          createdAt: m.createdAt,
        },
        score,
      })),
    };
  },
};
