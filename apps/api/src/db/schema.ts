import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import type { Entity, MemoryLink, MemoryTypeAttrs, Provenance } from '@thebrain/types';

/**
 * Drizzle schema — the single Postgres store behind the API.
 * Columns are snake_case in the DB; repositories map them to the camelCase
 * `@thebrain/types` contracts. Embeddings use pgvector (1024 dims).
 */

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull().default('user'),
  // Account lifecycle status (#267, epic #90): 'active' | 'suspended'. A
  // suspended account is locked out at both auth gates and stops receiving side
  // effects (notifications, nightly consolidation) — with NO data change
  // (§2.3). Defaults to 'active' so existing rows migrate cleanly. `suspended_at`
  // / `suspended_by` record WHEN and by WHICH operator; both null while active
  // and cleared on reactivation.
  status: text('status').notNull().default('active'),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspendedBy: uuid('suspended_by'),
  passwordHash: text('password_hash').notNull(),
  // Per-user budget cap (#106, ADR-0002 §2). The DB column is the SOURCE OF
  // TRUTH for spend enforcement — it survives restart. The model router holds an
  // in-memory per-(user,route) counter as the hot-path cache and reconciles it
  // here on threshold-cross (not a DB write per call).
  //
  // `monthly_budget_usd`: the spend ceiling per rolling month, in USD. A
  // generous default (1000) so existing callers are never suddenly rejected;
  // a low value is set explicitly when a cap is intended.
  monthlyBudgetUsd: real('monthly_budget_usd').notNull().default(1000),
  // `spend_usd`: accumulated spend in the CURRENT budget window, in USD. The
  // router reconciles its in-memory counter into this column; on cold start the
  // counter is re-seeded FROM this column, so spend survives restart.
  spendUsd: real('spend_usd').notNull().default(0),
  // `budget_reset_at`: the monthly ROLLING reset anchor. When `now >=
  // budget_reset_at`, `spend_usd` resets to 0 and the anchor advances one month.
  // Defaults to now() at row creation; the first reset is one month later.
  budgetResetAt: timestamp('budget_reset_at', { withTimezone: true }).notNull().defaultNow(),
  // IANA timezone (from the device) driving quiet-hours / circadian holding
  // (#116, ADR-0004). Non-INTERRUPT notifications are held during the user's
  // local 22:00–08:00 window. Defaults to 'UTC' so existing rows have a sane tz.
  tz: text('tz').notNull().default('UTC'),
  // Cached per-user frequency normaliser for the heat f₂ term (#132, ADR-0003
  // open-question 2): `freq = log(1 + access_count) / user_freq_norm`, where
  // `user_freq_norm = log(1 + max_access_count)` for that user. A per-user
  // denominator keeps a power user's high counts from pushing everyone's heat
  // out of band. It is a CACHE refreshed as a cheap aggregate inside the
  // scheduled recompute job (heat-recompute-queue.ts) — never per-write. Reads
  // (that job) clamp a null/too-small value to a floor so it never divides by
  // zero; a slightly stale denominator only nudges absolute heat and
  // self-corrects next cycle. Nullable so existing rows migrate cleanly (the
  // job seeds it on its first sweep).
  userFreqNorm: real('user_freq_norm'),
  // Last time the user was issued a session — set on register/login/refresh
  // (#62, ADR-0004). Drives the operator user list's "last active" column.
  // Nullable so existing rows migrate cleanly (null = not seen since it landed).
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Unified audit log (#255, epic #90 — began as #62's `admin_audit_log`). The ONE
 * append-only trail for EVERY privileged action: role changes (#62), session
 * revokes (#62), cross-user memory reads (#253), operator notifications (#262),
 * and future config/purge triggers. Each row records WHO did WHAT to WHOM, WHEN,
 * with structured `detail`. Append-only in the request path — there is NO
 * update/delete surface in any repository, and the purge job does not touch it
 * inside the retention window.
 *
 * `target_user_id` is nullable + ON DELETE SET NULL so the trail survives even if
 * the target account is later removed. `target_ref` is a nullable opaque handle
 * to a non-user target (e.g. a memory id, a config key) for actions that don't
 * target an account. `detail` is action-specific structured context.
 */
export const adminAuditLog = pgTable(
  'admin_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    action: text('action').notNull(),
    targetUserId: uuid('target_user_id').references(() => users.id, { onDelete: 'set null' }),
    targetRef: text('target_ref'),
    // The DB column stays `metadata` (its original #62 name) so the consolidation
    // is a pure add — no risky column rename on a live trail. The unified
    // contract exposes it as `detail` (#255); Drizzle maps the property → column.
    detail: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('admin_audit_actor_idx').on(table.actorUserId),
    index('admin_audit_target_idx').on(table.targetUserId),
    index('admin_audit_action_idx').on(table.action),
    // Reverse-chron paging for the viewer (#255): (created_at desc, id desc).
    index('admin_audit_created_idx').on(table.createdAt, table.id),
  ],
);
export type AdminAuditLogRow = typeof adminAuditLog.$inferSelect;

/**
 * Bulk-import batches (#63). One row per `POST /memory/import` call, recording
 * how many items were accepted vs rejected. Imported memories carry this row's id
 * in `memories.import_batch_id`, so `GET /memory/import/status/:batchId` can report
 * encode progress by grouping those memories' `encode_state`. Owner-scoped on read.
 */
export const importBatches = pgTable(
  'import_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accepted: integer('accepted').notNull().default(0),
    rejected: integer('rejected').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('import_batches_user_idx').on(table.userId)],
);
export type ImportBatchRow = typeof importBatches.$inferSelect;

export const memories = pgTable(
  'memories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Client-supplied idempotency key for capture (§ 04 "write is instant").
    // Nullable: rows created by other paths (e.g. derived memories) need none.
    // A unique (user_id, idempotency_key) index makes capture retries safe.
    idempotencyKey: uuid('idempotency_key'),
    // Multi-object split (#102, §04.5, ADR-0001 §3). One capture may split into N
    // memory objects that share ONE `parent_capture` (a UUIDv7 stamped at capture)
    // and the same `origin_text` (the raw capture), yet are typed/embedded/tiered/
    // forgotten independently. `parent_capture` groups the siblings; `origin_text`
    // lets recall reconstruct context ("you wrote this when you mentioned …").
    // Nullable so pre-#102 rows migrate cleanly; a single-object capture (the N=1
    // case) sets `parent_capture` to its own capture key and `origin_text` to its
    // text. Child ids are `uuid5(parent_capture, n)` (deterministic, so a replay
    // re-derives them) inserted with ON CONFLICT DO NOTHING — object-level idempotency.
    parentCapture: uuid('parent_capture'),
    originText: text('origin_text'),
    type: text('type').notNull(),
    // Visibility: 'active' | 'tombstoned' (never hard-deleted).
    status: text('status').notNull(),
    // Encode-pipeline progress, distinct from visibility: 'pending' | 'encoding' | 'encoded'.
    encodeState: text('encode_state').notNull().default('pending'),
    source: text('source').notNull(),
    rawText: text('raw_text').notNull(),
    text: text('text').notNull(),
    // Encoder's structured form — distinct from raw text/content.
    summary: text('summary'),
    // Embedding cache key (#97, §12 L2): sha256 of the text last embedded (the
    // summary). On re-encode, an unchanged summary yields the same hash → the
    // encoder skips the embed call rather than churning provider cost. Null
    // until the first embed; nullable so existing rows migrate cleanly.
    contentHash: text('content_hash'),
    // The bulk-import batch this memory came in with (#63), null for non-import
    // captures. A soft link (no FK) to an `import_batches` row so the import-status
    // endpoint can report per-batch encode progress by grouping on it.
    importBatchId: uuid('import_batch_id'),
    heat: real('heat').notNull(),
    tier: text('tier').notNull(),
    salience: real('salience').notNull().default(0.5),
    // Trustworthiness in [0, 1].
    confidence: real('confidence').notNull().default(0.7),
    accessCount: integer('access_count').notNull().default(0),
    // Structured entities extracted by the encoder (#98): graph-node candidates
    // `{ key, text, role, resolved }` for the associative-graph doorway (#79).
    // jsonb (unchanged at the SQL level) — this is a TYPE-ONLY change from the
    // former `string[]`, so the migration generator emits nothing.
    entities: jsonb('entities').$type<Entity[]>().notNull().default([]),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    links: jsonb('links').$type<MemoryLink[]>().notNull().default([]),
    // Reserved object-storage key for the verbatim audio/original. UNUSED while
    // object storage is off (#46): always null (voice transcribes then discards
    // the audio). Column kept as a reversible seam — no migration to drop it.
    rawRef: text('raw_ref'),
    // Soft expiry (was `expires_at`): when the memory becomes eligible for forgetting.
    ttlAt: timestamp('ttl_at', { withTimezone: true }),
    // Soft-delete tombstone marker (#111, ADR-0003). Set when a user deletes a
    // memory: `status` flips to 'tombstoned' and this records WHEN. Null while
    // active. The audited purge job (purge-queue.ts) — never the request path —
    // hard-deletes tombstones once `deleted_at` is past the retention window.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    // Trust + version trail: { origin: {...}, history: [...] }.
    provenance: jsonb('provenance').$type<Provenance>().notNull().default({} as Provenance),
    // Per-mem_type sub-schema payload (§ 11.7).
    typeAttrs: jsonb('type_attrs').$type<MemoryTypeAttrs>().notNull().default({}),
    isPrivate: boolean('is_private').notNull().default(false),
    version: integer('version').notNull().default(1),
    // Encode-pipeline BEHAVIOUR version that last encoded this row (#103, §04).
    // Stamped by `markEncoded`; the versioned re-encode backfill re-runs the
    // pipeline over rows with `encoder_version < CURRENT_ENCODER_VERSION`. Default
    // 0 so every pre-#103 row is stale on the first backfill (0 < current).
    encoderVersion: integer('encoder_version').notNull().default(0),
    // Reversible-merge provenance (#198, ADR-0008 J1 compaction). When same-moment
    // fragments are merged into one richer object, each fragment is tombstoned and
    // `superseded_by` points at the surviving merged memory; the merged memory's
    // `merged_from` lists the fragment ids it absorbed. This is a REVERSIBLE edge
    // (tombstone + back-pointer), never a hard delete — consolidation can be undone.
    supersededBy: uuid('superseded_by'),
    mergedFrom: jsonb('merged_from').$type<string[]>().notNull().default([]),
    // Abstraction-ladder provenance (#199, ADR-0008 J2 roll-up §08.6). When
    // recurring episodics are rolled UP into a higher-level semantic/thematic
    // object ("standups keep slipping on infra"), `derived_from` cites every
    // source memory the roll-up abstracts. Unlike `merged_from`, this NEVER
    // supersedes — the sources stay active and recallable; the roll-up derives
    // from them. A summary that can't cite its sources is a hallucination, so a
    // non-empty `derived_from` is a hard invariant on every derived object.
    derivedFrom: jsonb('derived_from').$type<string[]>().notNull().default([]),
    embedding: vector('embedding', { dimensions: 1024 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    // Heat-engine metadata (#131, ADR-0003 §06.3 / open-question 3). Both drive
    // the scheduled recompute loop (#167) and are stamped on the cheap on-access
    // re-warm. Nullable so existing rows migrate cleanly (no batch heat migration).
    // `heat_at`: when `heat` was last (re)computed — the job's staleness predicate.
    heatAt: timestamp('heat_at', { withTimezone: true }),
    // `tier_changed_at`: when `tier` last moved — the job's dwell check (§06.5).
    tierChangedAt: timestamp('tier_changed_at', { withTimezone: true }),
    // NOTE — keyword doorway β (#136): the FTS surface is a STORED generated
    // `tsvector` column `search_tsv` + a GIN index, added by hand-written
    // migration 0013. It is deliberately NOT modeled here: Drizzle has no
    // first-class `tsvector`/generated-column-with-expression type, so declaring
    // it would make the generator emit a plain `ADD COLUMN text` that contradicts
    // the `GENERATED ALWAYS AS (…) STORED` DDL. The repository reads it only via
    // raw `sql`` `` (see `searchByKeyword`), so no Drizzle column mapping is
    // needed. Trigram fallback reuses the 0001 `memories_text_trgm` /
    // `memories_summary_trgm` (`gin_trgm_ops`) indexes — 0013 adds ONLY the FTS
    // column + its GIN index.
  },
  (table) => [
    // Capture idempotency: a (user, key) pair maps to exactly one memory, so
    // retries with the same key collide and resolve to the existing row.
    uniqueIndex('memories_user_idempotency_key_idx').on(table.userId, table.idempotencyKey),
    // ANN index for recall (#5): HNSW over cosine distance on the embedding.
    index('memories_embedding_hnsw').using('hnsw', table.embedding.op('vector_cosine_ops')),
    // Temporal doorway (#137, ADR-0004, §05.2/§05.3 + §11.4): `created_at` is the
    // immutable event-time anchor (§11.2). These B-trees give the "when did I…"
    // doorway an index path for bounded time-range scans and last/first-occurrence
    // — usually a FILTER that gates the other doorways (δ≈0), not a scorer.
    //
    // Timeline recall ("what happened around last Tuesday"): leads with user_id
    // (tenancy is always first, #110), DESC on created_at so the common
    // newest-first / last-occurrence (`ORDER BY created_at DESC LIMIT 1`) read is
    // a forward index scan.
    index('ix_mo_user_created').on(table.userId, table.createdAt.desc()),
    // The same shape but PARTIAL on `status = 'active'`: recall must never surface
    // tombstones (#111), and most reads carry that predicate, so an active-only
    // index keeps the "exclude tombstones" range scan index-only and shrinks with
    // the working set rather than the whole corpus.
    index('ix_mo_user_active_created')
      .on(table.userId, table.createdAt.desc())
      .where(sql`status = 'active'`),
    // Candidate index for the scheduled heat-recompute job (#132, ADR-0003
    // §06.4). The per-user staleness SELECT filters `user_id = $u AND status =
    // 'active'` then orders by `heat_at` (a null/oldest `heat_at` is the most
    // stale). Leading with user_id keeps tenancy first (#110); the partial
    // `status = 'active'` predicate matches the job's active-only scan (#111)
    // so the index tracks the working set, not the whole corpus — this is what
    // keeps the candidate SELECT off a full-corpus scan (AC2). `heat_at NULLS
    // FIRST` (Postgres' ASC default) surfaces never-computed rows first.
    index('ix_mo_user_heat_at')
      .on(table.userId, table.heatAt)
      .where(sql`status = 'active'`),
    // Sibling lookup for the multi-object split (#102, §04.5): "the other objects
    // this capture produced". Tenancy leads (#110); a null `parent_capture` (pre-#102
    // rows) simply never matches a grouped read.
    index('ix_mo_user_parent_capture').on(table.userId, table.parentCapture),
  ],
);

/**
 * Graph doorway γ — canonical entity nodes (#138, ADR-0004 §05.3 γ / open-Q 2).
 * The day-1 form of the knowledge-graph epic (#16): one row per DISTINCT entity
 * for a user, so aliases/repeat mentions collapse onto a single node the walk
 * can seed from. Populated on the index fan-out from the encoder's `entities[]`
 * (#98) — see `memoryRepository.syncEntityGraph`.
 *
 * `normalized_name` is the dedup key: the encoder's already-lowercase/slugified
 * `entity.key` (defensively re-lowercased/trimmed on write). UNIQUE `(user_id,
 * normalized_name)` is what makes the fan-out idempotent (`ON CONFLICT DO
 * NOTHING`) and merges aliases (Phase-1 dedup is normalized-name only; true
 * coreference is #81 per ADR-0004). Tenancy leads (#110): a node belongs to
 * exactly one user, so another user's same-named entity is a SEPARATE node the
 * walk never crosses into.
 */
export const entities = pgTable(
  'entities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The dedup key — lowercase/trimmed `entity.key` (§05.3 γ alias merge).
    normalizedName: text('normalized_name').notNull(),
    // First-seen surface form (`entity.text`), for display/provenance only —
    // never the walk key. A later mention with a different surface form does not
    // overwrite it (ON CONFLICT DO NOTHING on the node).
    displayName: text('display_name'),
    // The entity's semantic role (§11.7 closed set) as first seen; advisory.
    role: text('role'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Alias/dedup + idempotent upsert target: one node per (user, normalized
    // name). This is the ON CONFLICT arbiter `syncEntityGraph` upserts against.
    uniqueIndex('entities_user_normalized_name_idx').on(table.userId, table.normalizedName),
    // Tenancy-first lookups (#110): seed resolution filters `user_id = $u AND
    // normalized_name IN (…)`; the unique index above already leads with
    // user_id, so this is the explicit per-user scan path for any non-name read.
    index('entities_user_idx').on(table.userId),
  ],
);

/**
 * Graph doorway γ — the memory↔entity bipartite edge (#138, ADR-0004 §05.3 γ /
 * open-Q 2). This normalized edge table — NOT the denormalized `memories.links`
 * jsonb (which stays a per-row display/provenance view) — is the WALK SURFACE:
 * B-tree indexes on BOTH endpoints make every hop of the recursive CTE an
 * indexed join rather than an O(corpus) jsonb scan.
 *
 * The graph is bipartite (memory ↔ entity); the walk goes memory → entity →
 * memory. `(memory_id, entity_id)` is the PRIMARY KEY so an edge is idempotent
 * (`ON CONFLICT DO NOTHING` on re-encode). `user_id` is denormalized onto the
 * edge so every hop can filter tenancy (#110) without an extra join back to the
 * node. Both FKs cascade on delete so a purged memory/entity drops its edges.
 */
export const memoryEntities = pgTable(
  'memory_entities',
  {
    memoryId: uuid('memory_id')
      .notNull()
      .references(() => memories.id, { onDelete: 'cascade' }),
    entityId: uuid('entity_id')
      .notNull()
      .references(() => entities.id, { onDelete: 'cascade' }),
    // Denormalized owner so each hop filters tenancy without a node join (#110).
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Hebbian association weight (§08.8 J4, #260): how strongly this memory↔entity
    // edge binds. Co-recall strengthens it (capped at 1), nightly decay cools an
    // untouched edge, and J4 prunes edges below the floor. New edges start at the
    // `DEFAULT_EDGE_WEIGHT` (@thebrain/core) — read the number from code, never
    // restate it here. The graph walk (searchByGraph / spreading activation)
    // orders neighbours by weight so reinforced associations surface first.
    weight: real('weight').notNull().default(0.5),
    // When `weight` was last reinforced (co-recall) — J4's decay-window cursor: an
    // edge untouched for EDGE_DECAY_AFTER_NIGHTS nights (measured from `now`)
    // decays. Defaults to the edge's creation instant so a fresh edge starts its
    // own decay window.
    weightUpdatedAt: timestamp('weight_updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Idempotent edge: one row per (memory, entity). The ON CONFLICT arbiter for
    // the fan-out's edge upsert — a re-encode's identical set is a no-op.
    primaryKey({ columns: [table.memoryId, table.entityId] }),
    // Both-endpoint B-trees so each CTE hop is an indexed join (ADR-0004 open-Q
    // 2): entity → memories (seed/expand) seeks on `(entity_id)`; memory →
    // entities (the intermediate expansion) seeks on `(memory_id)`. The PK above
    // already covers a `(memory_id, …)` prefix, but an explicit index keeps the
    // intent legible and independent of the PK column order.
    index('memory_entities_entity_idx').on(table.entityId),
    index('memory_entities_memory_idx').on(table.memoryId),
    // Tenancy-first scans (#110).
    index('memory_entities_user_idx').on(table.userId),
  ],
);

/**
 * Notification feedback per topic (#120, ADR-0004 §07). The learning half of the
 * notification policy: delivery outcomes accrue here as a per-`(user, topic)`
 * `multiplier` (clamped 0.4–1.6) that feeds the triage scorer (#115) — engaged
 * surfacings raise a topic's future priority, dismissed ones lower it. A running
 * `dismissal_count` drives the "3 dismissals → propose mute" rule; `muted` records
 * that the user accepted the proposal. `topic` is a memory tag (the salient
 * keyword the notification was about).
 */
export const topicFeedback = pgTable(
  'topic_feedback',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    topic: text('topic').notNull(),
    multiplier: real('multiplier').notNull().default(1),
    dismissalCount: integer('dismissal_count').notNull().default(0),
    muted: boolean('muted').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.topic] }),
    index('topic_feedback_user_idx').on(table.userId),
  ],
);

/**
 * Nightly-consolidation progress (#197, ADR-0008 §08.3). One row per
 * `(user_id, night)` — the idempotency key for the per-user nightly workflow. It
 * records the last consolidation job that fully completed so a crashed/retried
 * run RESUMES at the next unfinished job (never re-running J1–J3). `night` is the
 * user-LOCAL calendar date (YYYY-MM-DD, from `users.tz`); `last_completed_job` is
 * null before any job runs and the sentinel `'complete'` once the whole night is
 * done (re-running a completed night is then a safe no-op / quiet-day short-circuit).
 */
export const consolidationProgress = pgTable(
  'consolidation_progress',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    night: text('night').notNull(),
    lastCompletedJob: text('last_completed_job'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The §08.3 idempotency arbiter: exactly one progress row per user per night.
    primaryKey({ columns: [table.userId, table.night] }),
    index('consolidation_progress_user_idx').on(table.userId),
  ],
);

/**
 * Nightly-consolidation run AUDIT (#309, §13.2 exit criterion 3). Separate from
 * the {@link consolidationProgress} resume cursor ON PURPOSE — that row is the
 * single-purpose idempotency/resume key; THIS row is the durable per-night outcome
 * ledger that makes "zero data-loss over 14 nights" a checked number instead of a
 * faith-based tick. One row per `(user_id, night)`, UPSERTED each invocation:
 *   - `outcome`: `complete` | `partial` | `quiet` | `error` (the orchestrator emits
 *     complete/quiet/error; `partial` is reserved for a future non-throwing partial),
 *   - `counts`: per-job mutation tallies keyed by job (`{ J3: { recomputed, reTiered
 *     }, J4: { edgesStrengthened, edgesPruned }, … }`), aggregated from each J*Result,
 *   - `attempts`: 1 on first insert, +1 on every retry/resume that records again,
 *   - `incident`: STICKY — once true (a caught job error, or a future integrity
 *     assertion), it stays true across a clean resume, so a night that errored once
 *     then resumed-clean is NEVER indistinguishable from a night that ran clean,
 *   - `error`: the caught message on an errored invocation (null otherwise),
 *   - `resumed_from`: the `last_completed_job` this invocation resumed from (null on
 *     a fresh night) — the resume evidence §13.2 criterion 3 wants recorded.
 * Additive audit only: the reversibility invariant (§2.3) and the resume cursor are
 * untouched. `created_at` is set once; `updated_at` moves on every UPSERT.
 */
export const consolidationRun = pgTable(
  'consolidation_run',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    night: text('night').notNull(),
    outcome: text('outcome').notNull(),
    // Per-job numeric mutation tallies, keyed by job (`{ J3: { recomputed: 3 }, … }`).
    counts: jsonb('counts').$type<Record<string, Record<string, number>>>().notNull().default({}),
    attempts: integer('attempts').notNull().default(1),
    incident: boolean('incident').notNull().default(false),
    error: text('error'),
    resumedFrom: text('resumed_from'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Exactly one audit row per user per night (upserted); mirrors the progress PK.
    primaryKey({ columns: [table.userId, table.night] }),
    index('consolidation_run_user_idx').on(table.userId),
  ],
);

/**
 * Notifications (#9, INFORM verb). One row per proactive surface. Phase 0 is the
 * "one dumb rule": a time-triggered reminder parsed from a prospective memory.
 * Modeled on the `@thebrain/types` `Notification` contract.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // What caused this surface: 'time' | 'place' | 'pattern' | 'insight'. #9 only fires 'time'.
    trigger: text('trigger').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    // Idempotent delivery key (#114, ADR-0004): `notify:{object_id}:{lead_index}`.
    // The unified delivery pipeline INSERTs ON CONFLICT (delivery_key) DO NOTHING,
    // so a duplicate key (a pg-boss retry, a multi-lead re-fire) is a no-op that
    // sends nothing — the INSERT, not a check-then-send, decides ownership.
    // Nullable so pre-#114 rows migrate cleanly; the unique index ignores nulls.
    deliveryKey: text('delivery_key'),
    // The memory that triggered this (nullable for non-memory-backed insights).
    memoryId: uuid('memory_id').references(() => memories.id, { onDelete: 'cascade' }),
    // When the reminder is due to fire.
    deliverAt: timestamp('deliver_at', { withTimezone: true }).notNull(),
    // Set when the push has been sent.
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    // Set when the user dismisses it.
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    // The last rating the user gave this surface from the in-app feed (#258):
    // 'engaged' | 'glad' | 'not-useful'. Feeds the #120 feedback loop; a 'glad'
    // outcome is the #204 exit-gate rating event, made countable by this column.
    feedbackOutcome: text('feedback_outcome'),
    // When that rating was recorded — lets the exit-gate telemetry count
    // glad-it-told-me events per week without touching the feedback-loop tables.
    feedbackAt: timestamp('feedback_at', { withTimezone: true }),
    // The triage CLASS the scorer assigned this surface (#297, ADR-0004):
    // 'INTERRUPT' | 'TIMELY' | 'DIGEST' | 'SILENT'. The class already flows
    // through the delivery gate as an INPUT (#116 quiet hours, #117 bucket) but
    // was thrown away at write time — persisting it makes every delivery outcome
    // attributable per class, which is what the #204 exit-gate metrics (#298
    // per-class dismissal breakdown) depend on. Nullable: pre-#297 rows migrate
    // as NULL (the class simply wasn't recorded for them).
    triageClass: text('triage_class'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('notifications_user_idx').on(table.userId),
    // Persistent dedup for the delivery pipeline (#114): one row per delivery
    // key. INSERT … ON CONFLICT (delivery_key) DO NOTHING keys off this index,
    // making "duplicate key → no-op" race-safe under concurrent pg-boss retries.
    uniqueIndex('notifications_delivery_key_idx').on(table.deliveryKey),
  ],
);

/**
 * Device push tokens (#9). Stores each user's Expo push token(s) so the
 * reminders worker can deliver a push when a notification fires. A user may
 * have several devices; `(user_id, token)` is unique so re-registering the same
 * device updates in place rather than duplicating.
 */
export const deviceTokens = pgTable(
  'device_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The Expo push token, e.g. "ExponentPushToken[xxxxxxxx]".
    token: text('token').notNull(),
    platform: text('platform'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('device_tokens_user_token_idx').on(table.userId, table.token)],
);

export const refreshTokens = pgTable('refresh_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Recall co-activation log (§08.8, #259). One row per ANSWERED ask, recording the
 * memory ids that actually GROUNDED the answer (the post-citation-verifier ids, not
 * the raw shortlist — strengthening the shortlist would strengthen noise). This is
 * the write-only training signal for J4 (Hebbian link strengthening, #260): "these
 * memories surfaced together". Deliberately no FK on `memory_ids` — the ids
 * reference tombstonable memories, so we tolerate dangling ids rather than cascade.
 * Rows are TTL'd by the audited purge job after the retention window (keyed on
 * `asked_at`); nothing reads this table yet.
 */
export const recallCoactivation = pgTable(
  'recall_coactivation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Optional recall trace id (no request-scoped tracing plumbing yet; nullable
    // so the column is ready when that lands).
    traceId: text('trace_id'),
    // The cited/used memory ids that grounded the answer. No FK: see table doc.
    memoryIds: uuid('memory_ids').array().notNull(),
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('recall_coactivation_user_idx').on(table.userId)],
);

/**
 * Persisted ask conversations (§05.9 follow-on, #265). One row per durable ask
 * thread, owned by the user. The `session_id` is the SAME correlator the ask
 * request already carries (#206, §05.9) — we do NOT invent a second id; a new
 * `sessionId` opens a conversation, a reused one appends turns to it. A unique
 * `(user_id, session_id)` index makes "open-or-reuse" a single owner-scoped
 * lookup and prevents two threads sharing a session under a user. `last_turn_at`
 * tracks the most recent turn so the list can order newest-first cheaply.
 *
 * Tombstoned on delete (§2.3) — `status='tombstoned'` + `deleted_at`; the request
 * path NEVER hard-deletes (the audited purge job owns hard removal). Rows stay
 * on-box (Postgres): turn text may derive from private memories, but it never
 * leaves for a third-party provider, so the privacy fence (§2.2) is not implicated.
 */
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The ask-request session id (#206) — the thread correlator, not a new id.
    sessionId: uuid('session_id').notNull(),
    title: text('title'),
    // Lifecycle (§2.3): 'active' | 'tombstoned'. Soft-delete only in the request path.
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Bumped on every appended turn so newest-first ordering is a plain column sort.
    lastTurnAt: timestamp('last_turn_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    // Owner-scoped "open-or-reuse this session" lookup + one thread per session/user.
    uniqueIndex('conversations_user_session_idx').on(table.userId, table.sessionId),
    index('conversations_user_last_turn_idx').on(table.userId, table.lastTurnAt),
  ],
);

/**
 * A single turn in a persisted ask conversation (#265). `role` is 'user' (the
 * question) or 'assistant' (the grounded answer). Assistant turns record the
 * `cited_memory_ids` that grounded the answer and the §05.6 `confidence_band`.
 * Deliberately NO FK on `cited_memory_ids` — the ids reference tombstonable
 * memories, so we tolerate dangling ids rather than cascade (mirrors #259's
 * recall_coactivation). Ordered within a thread by `created_at`.
 */
export const conversationTurns = pgTable(
  'conversation_turns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    // The cited memory ids that grounded an assistant turn. No FK: see table doc.
    citedMemoryIds: uuid('cited_memory_ids').array().notNull().default(sql`'{}'::uuid[]`),
    confidenceBand: text('confidence_band'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('conversation_turns_conversation_idx').on(table.conversationId, table.createdAt)],
);

/**
 * DB-backed runtime config (#254, epic #90). ONE row per allowlisted knob key
 * (`recall.confidenceBands`, `notifications.tokenBucket`, …). A row's presence is
 * the OVERRIDE: the config service returns the row's `value` when present and the
 * code default otherwise, so a key with no row behaves exactly like the hardcoded
 * constant. SINGLE-ROW-PER-KEY (no history table) — the unified audit log (#255)
 * carries the before/after trail, so this table only ever holds the CURRENT
 * value. `updated_by` is the actor of the last change (nullable so a seed/default
 * insert without an actor is representable). This is the admin plane (superadmin
 * route-gated), so — like `admin_audit_log` — it is NOT per-user scoped.
 */
export const systemConfig = pgTable('system_config', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<unknown>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
});

/**
 * Feature flags + A/B experiments (#264, epic #90). ONE row per flag key,
 * operator-managed. `enabled` is the kill switch (false = OFF for everyone).
 * `variants` empty = a boolean flag; non-empty = a variant (A/B/n) flag.
 * `rollout_pct` is the % of the non-allowlisted population IN (stable per-user
 * bucketing, computed purely in `@thebrain/core`, decides who). `allowlist` are
 * user ids always IN. Like `system_config` this is the ADMIN plane (superadmin
 * route-gated) — NOT per-user scoped; `updated_by` is the last actor for provenance.
 * SINGLE-ROW-PER-KEY (no history) — the unified audit log (#255) carries the trail.
 */
export const featureFlags = pgTable('feature_flags', {
  key: text('key').primaryKey(),
  description: text('description').notNull().default(''),
  enabled: boolean('enabled').notNull().default(false),
  // Ordered variant labels; empty array = boolean flag.
  variants: text('variants').array().notNull().default(sql`'{}'::text[]`),
  rolloutPct: integer('rollout_pct').notNull().default(0),
  // User ids always IN (no FK: an allowlisted id referencing a since-deleted user
  // is harmless — evaluation just never matches it — and cascading is undesirable).
  allowlist: uuid('allowlist').array().notNull().default(sql`'{}'::uuid[]`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
});
export type FeatureFlagRow = typeof featureFlags.$inferSelect;

/**
 * Feature-flag exposure log (#264). ONE row the FIRST time a (user, flag) pair is
 * evaluated — the A/B readout signal. `unique(user_id, flag_key)` + an
 * `ON CONFLICT DO NOTHING` upsert makes "log the first exposure exactly once"
 * idempotent under concurrent asks (the exposure AC). Records the `variant` the
 * user was assigned at first exposure (nullable: a boolean flag / OUT user). Written
 * fire-and-forget OFF the response path (like the co-activation log #259), so a
 * logging failure never affects the user's request. `first_exposed_at` is injected
 * (§2.6). Owner-scoped by `user_id` — repository reads never cross users; the
 * per-variant COUNT for `/admin/stats` is an admin-plane aggregate (no per-row user).
 */
export const flagExposures = pgTable(
  'flag_exposures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    flagKey: text('flag_key').notNull(),
    // The variant assigned at first exposure; null for a boolean flag / OUT user.
    variant: text('variant'),
    firstExposedAt: timestamp('first_exposed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Idempotency key: one exposure row per (user, flag). Backs ON CONFLICT DO NOTHING.
    uniqueIndex('flag_exposures_user_flag_idx').on(table.userId, table.flagKey),
    // Per-flag variant aggregation for the stats readout.
    index('flag_exposures_flag_idx').on(table.flagKey),
  ],
);
export type FlagExposureRow = typeof flagExposures.$inferSelect;

export type UserRow = typeof users.$inferSelect;
export type ConversationRow = typeof conversations.$inferSelect;
export type ConversationTurnRow = typeof conversationTurns.$inferSelect;
export type SystemConfigRow = typeof systemConfig.$inferSelect;
export type RecallCoactivationRow = typeof recallCoactivation.$inferSelect;
export type MemoryRow = typeof memories.$inferSelect;
export type RefreshTokenRow = typeof refreshTokens.$inferSelect;
export type NotificationRow = typeof notifications.$inferSelect;
export type DeviceTokenRow = typeof deviceTokens.$inferSelect;
export type EntityRow = typeof entities.$inferSelect;
export type MemoryEntityRow = typeof memoryEntities.$inferSelect;
