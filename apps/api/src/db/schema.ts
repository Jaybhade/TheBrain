import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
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
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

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

export type UserRow = typeof users.$inferSelect;
export type MemoryRow = typeof memories.$inferSelect;
export type RefreshTokenRow = typeof refreshTokens.$inferSelect;
export type NotificationRow = typeof notifications.$inferSelect;
export type DeviceTokenRow = typeof deviceTokens.$inferSelect;
