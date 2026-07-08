import { z } from 'zod';
import { isoDateTime, paginationQuerySchema, uuid } from './common.js';

/**
 * Storage tiers, hottest → coldest. Defined here (a tier is a memory attribute)
 * so the heat math in `./heat.ts` can import it without a circular dependency —
 * heat depends on the memory taxonomy, not the other way round.
 */
export const TIERS = ['hot', 'warm', 'cool', 'cold', 'frozen'] as const;
export const tierSchema = z.enum(TIERS);
export type Tier = z.infer<typeof tierSchema>;

/**
 * The memory object — MNEMO's central record (deep-dive § 11).
 * Small fields, huge influence: a few columns decide tier, ranking and recall.
 *
 * ── § 11.5–11.6 one-truth / one-uuid cross-store invariant ──────────────────
 * Every memory has exactly ONE canonical row keyed by `id` (a UUID). That `id`
 * addresses the memory in *every* future store — the relational row is the
 * source of truth; the vector index, the BM25/full-text index, the graph edges
 * and any object-storage blob (see `rawRef`) are all DERIVED, rebuildable
 * projections keyed by the same `id`. We never fork the truth across stores and
 * we never hard-delete: `status` flips to `tombstoned` for visibility, the row
 * stays. No new stores are introduced here — only the canonical object grows.
 */

/** Memory classification, drawn from the cognitive model (§ 11.7). */
export const MEMORY_TYPES = [
  'episodic', // a specific event ("met Priya at the cafe")
  'semantic', // a fact / belief ("Priya is allergic to peanuts")
  'prospective', // an intention / future action ("call the dentist Friday")
  'emotional', // an affective trace ("felt anxious before the demo")
  'procedural', // a how-to ("the deploy runbook")
] as const;
export const memoryTypeSchema = z.enum(MEMORY_TYPES);
export type MemoryType = z.infer<typeof memoryTypeSchema>;

/** How a memory entered the system (the capture verb). */
export const CAPTURE_SOURCES = ['voice', 'text', 'import', 'derived'] as const;
export const captureSourceSchema = z.enum(CAPTURE_SOURCES);
export type CaptureSource = z.infer<typeof captureSourceSchema>;

/**
 * Visibility lifecycle (§ 11). `active` is live; `tombstoned` is soft-deleted
 * (hidden from recall, never hard-deleted). This is purely about visibility —
 * it is NOT the encode-pipeline state (see `encodeState`).
 */
export const MEMORY_STATUSES = ['active', 'tombstoned'] as const;
export const memoryStatusSchema = z.enum(MEMORY_STATUSES);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;

/**
 * Encode-pipeline progress, a SEPARATE concern from visibility. A freshly
 * captured memory is `pending`, moves to `encoding` while the async pipeline
 * (classify → embed → link) runs, and lands at `encoded`.
 */
export const ENCODE_STATES = ['pending', 'encoding', 'encoded'] as const;
export const encodeStateSchema = z.enum(ENCODE_STATES);
export type EncodeState = z.infer<typeof encodeStateSchema>;

/**
 * The semantic role an extracted entity plays (#98). A small CLOSED set chosen
 * so the associative-graph doorway (#79) can type its nodes. The encoder's
 * extraction stage tags each entity with exactly one of these:
 *  - person       — a named individual ("Priya")
 *  - place        — a location or venue ("Blue Bottle")
 *  - time         — a temporal reference ("Friday", "tomorrow")
 *  - organization — a company / team / institution
 *  - thing        — a concrete object
 *  - concept      — an abstract topic / idea
 */
export const ENTITY_ROLES = [
  'person',
  'place',
  'time',
  'organization',
  'thing',
  'concept',
] as const;
export const entityRoleSchema = z.enum(ENTITY_ROLES);
export type EntityRole = z.infer<typeof entityRoleSchema>;

/**
 * A single entity extracted from a memory by the encoder's extraction stage
 * (#98). Entities become nodes/edges in the associative graph (#79).
 *  - `key`      — a stable normalized slug for the entity (lowercase, spaces→'-')
 *                 so the same surface form maps to the same graph node.
 *  - `text`     — the surface form as it appeared in the memory.
 *  - `role`     — the semantic role (see {@link entityRoleSchema}).
 *  - `resolved` — true once `key` maps to a KNOWN canonical entity. There is no
 *                 canonical entity store yet (full resolution is #79/graph work),
 *                 so the encoder currently leaves this `false` for every entity.
 */
export const entitySchema = z.object({
  key: z.string(),
  text: z.string(),
  role: entityRoleSchema,
  resolved: z.boolean().default(false),
});
export type Entity = z.infer<typeof entitySchema>;

/** A typed link between two memories in the knowledge graph. */
export const memoryLinkSchema = z.object({
  toId: uuid,
  relation: z.string(), // e.g. "about", "caused-by", "follows"
  weight: z.number().min(0).max(1).default(0.5),
});
export type MemoryLink = z.infer<typeof memoryLinkSchema>;

/* ── Provenance — the trust + version trail (§ 11) ───────────────────────── */

/** Where a memory originally came from. */
export const provenanceOriginSchema = z.object({
  source: captureSourceSchema,
  at: isoDateTime,
  device: z.string().optional(),
});
export type ProvenanceOrigin = z.infer<typeof provenanceOriginSchema>;

/** One entry in the lossy-rewrite version trail. */
export const provenanceHistoryEntrySchema = z.object({
  v: z.number().int().positive(),
  summary: z.string(),
  cause: z.string(), // why the rewrite happened, e.g. "reconsolidation", "edit"
  at: isoDateTime,
});
export type ProvenanceHistoryEntry = z.infer<typeof provenanceHistoryEntrySchema>;

/**
 * Provenance: the origin of a memory plus its version history. Versioning is a
 * lossy rewrite — bumping `summary` increments `version` and appends a
 * `{ v, summary, cause, at }` entry to `history`.
 */
export const provenanceSchema = z.object({
  origin: provenanceOriginSchema,
  history: z.array(provenanceHistoryEntrySchema).default([]),
});
export type Provenance = z.infer<typeof provenanceSchema>;

/* ── Per-mem_type sub-schemas (§ 11.7) ───────────────────────────────────── */

export const episodicAttrsSchema = z.object({
  eventTime: isoDateTime.optional(),
  participants: z.array(z.string()).default([]),
  location: z.string().optional(),
});
export type EpisodicAttrs = z.infer<typeof episodicAttrsSchema>;

/** Lifecycle of a prospective memory's trigger. */
export const PROSPECTIVE_FIRE_STATES = ['armed', 'fired', 'cancelled'] as const;
export const prospectiveFireStateSchema = z.enum(PROSPECTIVE_FIRE_STATES);
export type ProspectiveFireState = z.infer<typeof prospectiveFireStateSchema>;

export const prospectiveAttrsSchema = z.object({
  /** A free-form trigger spec ("Fri 9am", "when near the pharmacy"). */
  triggerSpec: z.string(),
  fireState: prospectiveFireStateSchema.default('armed'),
  workflowId: z.string().optional(),
});
export type ProspectiveAttrs = z.infer<typeof prospectiveAttrsSchema>;

export const semanticAttrsSchema = z.object({
  sourceMemoryIds: z.array(uuid).default([]),
  subject: z.string().optional(),
  predicate: z.string().optional(),
});
export type SemanticAttrs = z.infer<typeof semanticAttrsSchema>;

export const emotionalAttrsSchema = z.object({
  /** Pleasantness in [-1, 1]. */
  valence: z.number().min(-1).max(1),
  /** Intensity in [0, 1]. */
  arousal: z.number().min(0).max(1),
  triggerTopic: z.string().optional(),
});
export type EmotionalAttrs = z.infer<typeof emotionalAttrsSchema>;

export const proceduralAttrsSchema = z.object({
  steps: z.array(z.string()).default([]),
  appliesTo: z.string().optional(),
});
export type ProceduralAttrs = z.infer<typeof proceduralAttrsSchema>;

/**
 * `typeAttrs` carries the per-mem_type payload. It is stored as opaque jsonb;
 * `memoryTypeAttrsFor(type)` returns the matching sub-schema so callers can
 * validate against the memory's `type`. An empty object `{}` is always valid
 * (defaults are filled by the encoder over time).
 */
export const memoryTypeAttrsSchema = z.record(z.string(), z.unknown());
export type MemoryTypeAttrs = z.infer<typeof memoryTypeAttrsSchema>;

/** The sub-schema that governs a given memory `type`'s `typeAttrs`. */
export function memoryTypeAttrsFor(type: MemoryType): z.ZodTypeAny {
  switch (type) {
    case 'episodic':
      return episodicAttrsSchema.partial();
    case 'prospective':
      return prospectiveAttrsSchema.partial();
    case 'semantic':
      return semanticAttrsSchema.partial();
    case 'emotional':
      return emotionalAttrsSchema.partial();
    case 'procedural':
      return proceduralAttrsSchema.partial();
  }
}

/** The canonical memory object, shared across every surface. */
export const memorySchema = z.object({
  id: uuid,
  userId: uuid,
  type: memoryTypeSchema,
  /** Visibility: active | tombstoned (never hard-deleted). */
  status: memoryStatusSchema,
  /** Encode-pipeline progress, distinct from visibility. */
  encodeState: encodeStateSchema,
  source: captureSourceSchema,

  /**
   * Multi-object split (#102, §04.5, ADR-0001 §3). A UUIDv7 stamped ONCE at
   * capture that groups every object one capture produced; a single-object
   * capture (N=1) still carries its own capture key here. Sibling objects share
   * this value and are typed/embedded/tiered/forgotten independently. Nullable so
   * pre-#102 rows migrate cleanly.
   */
  parentCapture: uuid.nullable().default(null),
  /**
   * The raw capture text, retained on EVERY object a capture splits into (#102,
   * §04.5) so recall can reconstruct the original context regardless of which
   * split object surfaced. Nullable for pre-#102 rows.
   */
  originText: z.string().nullable().default(null),

  /** Raw text as captured. */
  rawText: z.string(),
  /** Re-transcribed / cleaned text used for embedding & display. */
  text: z.string(),
  /** The encoder's structured form — distinct from raw `text`/`content`. */
  summary: z.string().nullable().default(null),

  /** Heat in [0, 1] and the tier it currently buckets into. */
  heat: z.number().min(0).max(1),
  tier: tierSchema,
  salience: z.number().min(0).max(1).default(0.5),
  /** Trustworthiness in [0, 1]. */
  confidence: z.number().min(0).max(1).default(0.7),
  accessCount: z.number().int().nonnegative(),

  /**
   * Structured entities extracted by the encoder (#98). Each is a typed graph
   * node candidate `{ key, text, role, resolved }` for the associative-graph
   * doorway (#79). Was a bare `string[]`; now carries role + resolution state.
   */
  entities: z.array(entitySchema).default([]),
  tags: z.array(z.string()).default([]),
  links: z.array(memoryLinkSchema).default([]),

  /**
   * Reserved object-storage key for the verbatim audio/original. UNUSED while
   * object storage is off (#46): voice captures transcribe then discard the
   * audio, so this is always null. Kept as a reversible seam for when blob
   * storage returns — do not repurpose.
   */
  rawRef: z.string().nullable().default(null),

  /** Soft expiry — when the memory becomes eligible for forgetting. */
  ttlAt: isoDateTime.nullable().default(null),

  /**
   * Soft-delete tombstone marker (#111, ADR-0003). Null while `status` is
   * `active`; set to the deletion time when the user tombstones the memory. The
   * row is retained — only the audited purge job hard-deletes, past a retention
   * window. Never set or read on the request path beyond delete itself.
   */
  deletedAt: isoDateTime.nullable().default(null),

  /** The trust + version trail (origin + lossy-rewrite history). */
  provenance: provenanceSchema,
  /** Per-mem_type payload (see § 11.7 / `memoryTypeAttrsFor`). */
  typeAttrs: memoryTypeAttrsSchema.default({}),

  /** Recall is a lossy write: each summary rewrite bumps the version. */
  version: z.number().int().nonnegative().default(1),

  /**
   * The encode-pipeline BEHAVIOUR version that last encoded this object (#103,
   * § 04). Stamped by the encoder when it marks the object `encoded`; bumped over
   * an existing corpus by the versioned re-encode backfill when the deployed
   * `CURRENT_ENCODER_VERSION` moves ahead of it. Distinct from `version` (the
   * lossy-rewrite trail): this tracks WHICH encoder produced the current
   * derivations, so a classifier/summary improvement can be rolled forward across
   * old rows. Existing pre-#103 rows default to 0 (always stale on first backfill).
   */
  encoderVersion: z.number().int().nonnegative().default(0),

  /**
   * Privacy fence (§ 13.7). A private memory is NEVER sent to a third-party
   * model (embedding or LLM). It stays on-device or goes to a first-party
   * endpoint only. Phase 0: private memories are excluded from all LLM contexts.
   */
  isPrivate: z.boolean().default(false),

  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  lastAccessedAt: isoDateTime.nullable().default(null),

  /**
   * Heat-engine metadata (#131, ADR-0003 §06.3). Surfaced like `lastAccessedAt`
   * — nullable until first stamped. `heatAt` is when `heat` was last (re)computed
   * (the scheduled job's staleness predicate); `tierChangedAt` is when `tier`
   * last moved (its dwell check, §06.5). The on-access re-warm stamps both.
   */
  heatAt: isoDateTime.nullable().default(null),
  tierChangedAt: isoDateTime.nullable().default(null),
});
export type Memory = z.infer<typeof memorySchema>;

/**
 * Query for `GET /memory/` — pagination plus the optional browse filters (#56).
 * Extends {@link paginationQuerySchema} (limit + cursor) with free-text `q` and
 * exact `tier`/`type` filters. All filters are optional and compose (AND); `q`
 * is trimmed and must be non-empty when present (a blank search is no filter).
 */
export const memoryListQuerySchema = paginationQuerySchema.extend({
  q: z.string().trim().min(1).optional(),
  tier: tierSchema.optional(),
  type: memoryTypeSchema.optional(),
});
export type MemoryListQuery = z.infer<typeof memoryListQuerySchema>;

/** The subset returned in list/recall results (no heavy fields). */
export const memorySummarySchema = memorySchema.pick({
  id: true,
  type: true,
  tier: true,
  heat: true,
  text: true,
  summary: true,
  confidence: true,
  tags: true,
  createdAt: true,
});
export type MemorySummary = z.infer<typeof memorySummarySchema>;
