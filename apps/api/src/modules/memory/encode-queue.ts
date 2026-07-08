import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { PgBoss, type Job } from 'pg-boss';
import type { Entity, Memory, MemoryType, MemoryTypeAttrs } from '@thebrain/types';
import { memoryTypeAttrsFor } from '@thebrain/types';
import { computeHeat, tierForHeat } from '@thebrain/core';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { getEmbeddingProvider, type EmbeddingProvider } from './embedding/index.js';
import { type LlmProvider } from './llm/index.js';
import { resolveIngest } from '../../platform/model-router/index.js';
import { getTranscriptionProvider } from './transcription/index.js';
import { memoryRepository } from './memory.repository.js';
import { childObjectId } from './ids.js';
import { CURRENT_ENCODER_VERSION } from './encoder-version.js';
import { maybeArmReminder } from './reminder-arm.js';
import { scoreMemory, resolveTtl } from './scoring.js';
import {
  cosineSimilarity,
  isFiller,
  isSelfCancel,
  LOW_CONFIDENCE_TAG,
  NEAR_DUP_COSINE_THRESHOLD,
  NEAR_DUP_WINDOW_MS,
} from './attention-gate.js';

/**
 * Durable encode queue (#49). Replaces the Phase-0 fire-and-forget
 * `queueMicrotask` dispatch with a Postgres-backed pg-boss queue so an encode
 * job survives a process restart/crash and is retried with backoff.
 *
 * "Write is instant, thinking is async" (deep-dive § 04): capture performs only
 * the durable row write + ACK, then enqueues a durable job here. A worker —
 * started on API boot (and in the test global-setup) — drains the queue off the
 * request path. pg-boss connects via `DATABASE_URL` and self-manages its own
 * `pgboss` schema on `start()`; no new infra or env is required.
 */

export const ENCODE_QUEUE = 'encode';
export const VOICE_ENCODE_QUEUE = 'voice-encode';

interface EncodeJob {
  memoryId: string;
  // The owner travels in the payload so the worker's row read is owner-scoped
  // (#110 user-isolation): the encoder fetches the captured row via
  // `findById(userId, memoryId)`, never an unscoped by-id lookup.
  userId: string;
}
interface VoiceEncodeJob {
  memoryId: string;
  audioPath: string;
  userId: string;
}

/**
 * Retry/backoff policy applied to both queues. A re-delivered or retried job is
 * safe because the encode work is idempotent on `memoryId` (it re-runs the
 * embed + markEncoded against the same row), and we additionally key jobs on
 * `memoryId` via `singletonKey` so a duplicate enqueue collapses to one job.
 */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/**
 * Worker poll cadence. pg-boss defaults to a 2s base poll; tests set this low
 * (via `ENCODE_POLL_INTERVAL_SECONDS`) so the "poll until encoded" loops see
 * jobs run promptly instead of flaking near the deadline.
 */
function pollingIntervalSeconds(): number {
  return env.ENCODE_POLL_INTERVAL_SECONDS;
}

let bossPromise: Promise<PgBoss> | null = null;

/**
 * Lazily construct + start a single pg-boss instance, started once per process.
 * It creates its own `pgboss` schema on first start and declares both queues so
 * `send()` and `work()` can address them.
 */
export async function getBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({
        connectionString: env.DATABASE_URL,
        // Keep the queue's own pool small so it never starves the app's DB pool
        // (the app/test client is `max: 10`). The worker is low-throughput.
        max: 2,
        // We don't use pg-boss cron scheduling — disable it to cut idle DB chatter.
        schedule: false,
      });
      boss.on('error', (error: unknown) => logger.error({ err: error }, 'pg-boss error'));
      await boss.start();
      await boss.createQueue(ENCODE_QUEUE, QUEUE_OPTIONS);
      await boss.createQueue(VOICE_ENCODE_QUEUE, QUEUE_OPTIONS);
      return boss;
    })();
  }
  return bossPromise;
}

/**
 * Hand a freshly captured memory off to the durable encoder. Returns once the
 * job is committed to Postgres — it MUST NOT run the encode on the request path
 * (the 202 ACK has already been sent). Keyed on `memoryId` so a duplicate
 * enqueue collapses to a single job. Errors are logged, never surfaced to the
 * (already-responded) caller.
 */
export function enqueueEncode(memoryId: string, userId: string): void {
  void (async () => {
    try {
      const boss = await getBoss();
      await boss.send(ENCODE_QUEUE, { memoryId, userId }, { singletonKey: memoryId });
    } catch (error) {
      logger.error({ err: error, memoryId }, 'failed to enqueue encode');
    }
  })();
}

/**
 * Hand a freshly uploaded audio memory off to the durable voice encoder. Same
 * contract as {@link enqueueEncode}; the temp audio path travels in the job
 * payload so the worker can transcribe then discard it.
 */
export function enqueueVoiceEncode(memoryId: string, audioPath: string, userId: string): void {
  void (async () => {
    try {
      const boss = await getBoss();
      await boss.send(
        VOICE_ENCODE_QUEUE,
        { memoryId, audioPath, userId },
        { singletonKey: memoryId },
      );
    } catch (error) {
      logger.error({ err: error, memoryId, audioPath }, 'failed to enqueue voice encode');
    }
  })();
}

/**
 * Embed text for encode — UNLESS the privacy fence (#112, ADR-0003) blocks it.
 * A private memory must never reach a third-party embedding API, so with a
 * third-party provider we skip embedding entirely; the row stays recallable via
 * the in-Postgres keyword/FTS doorway (#79) instead. A local provider (the
 * deterministic fake) embeds in-process, so private rows may be embedded by it.
 * Returns the vector to persist, or `null` when embedding was skipped (private +
 * third-party) or the provider returned nothing.
 *
 * Exported so the regression test can prove a third-party provider's `embed` is
 * NEVER called with a private memory's text (#76/#112 AC).
 */
export async function embedForEncode(
  provider: EmbeddingProvider,
  memory: { isPrivate: boolean; text: string },
): Promise<number[] | null> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.embedding-skipped' },
      'private memory excluded from third-party embedding (privacy fence #112)',
    );
    return null;
  }
  const [vector] = await provider.embed([memory.text]);
  return vector ?? null;
}

/**
 * Produce the encoder summary — UNLESS the privacy fence (#112, ADR-0003) blocks
 * it. #97 distils the text on a cheap LLM, but a third-party LLM is off-box: a
 * private memory's text must never reach it (the same invariant as embedding).
 * So for a private memory with a third-party LLM we DON'T summarize — the raw
 * text is its own summary (it never leaves the box) and remains the FTS/recall
 * source (#79/#80). A local LLM (the deterministic fake) may summarize a private
 * memory in-process.
 *
 * Exported so the regression test can prove a third-party LLM's `summarize` is
 * NEVER called with a private memory's text (#76/#112 AC).
 */
export async function summarizeForEncode(
  provider: LlmProvider,
  memory: { isPrivate: boolean; text: string },
): Promise<string> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.summarize-skipped' },
      'private memory excluded from third-party summarize (privacy fence #112)',
    );
    return memory.text;
  }
  return provider.summarize(memory.text);
}

/**
 * Extract entities/tags for encode — UNLESS the privacy fence (#112, ADR-0003)
 * blocks it. #98 pulls structured `entities[]`/`tags[]` on a cheap LLM, but a
 * third-party LLM is off-box: a private memory's text must never reach it (the
 * same invariant as summarize/embed). So for a private memory with a third-party
 * LLM we DON'T extract — the row carries no graph entities/tags but stays
 * recallable via the in-Postgres keyword/FTS doorway on its text (#79). A local
 * LLM (the deterministic fake) may extract from a private memory in-process.
 *
 * Exported so the regression test can prove a third-party LLM's `extract` is
 * NEVER called with a private memory's text (#76/#112 AC).
 */
export async function extractForEncode(
  provider: LlmProvider,
  memory: { isPrivate: boolean; text: string },
): Promise<{ entities: Entity[]; tags: string[] }> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.extraction-skipped' },
      'private memory excluded from third-party entity/tag extraction (privacy fence #112)',
    );
    return { entities: [], tags: [] };
  }
  return provider.extract(memory.text);
}

/**
 * Classify the memory type for encode (#96, §11.7) — UNLESS the privacy fence
 * (#112, ADR-0003) blocks it. The classifier is an off-box LLM call (the `fast`
 * class, via the model router), so a private memory's text must never reach a
 * third-party model: with a third-party provider we DON'T classify and keep the
 * capture's current type (episodic at capture time) — the same conservative
 * default the field held before this stage. A local LLM (the deterministic fake)
 * may classify a private memory in-process. Returns the chosen {@link MemoryType},
 * or `null` when classification was fenced (private + third-party) so the caller
 * leaves the row's type untouched.
 *
 * Exported so the regression test can prove a third-party LLM's `classifyType`
 * is NEVER called with a private memory's text (§2.2 / #112 AC).
 */
export async function classifyForEncode(
  provider: LlmProvider,
  memory: { isPrivate: boolean; text: string },
): Promise<MemoryType | null> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.classify-skipped' },
      'private memory excluded from third-party type classification (privacy fence #112)',
    );
    return null;
  }
  const { type } = await provider.classifyType(memory.text);
  return type;
}

/**
 * Split the capture into its N object drafts for encode (#102, §04.5) — UNLESS
 * the privacy fence (#112, ADR-0003) blocks it. The split is an off-box LLM call
 * (the `fast` class, via the model router), so a private memory's text must never
 * reach a third-party model: with a third-party provider we DON'T split and keep
 * the capture as a SINGLE object (`[text]`) — the same conservative single-object
 * behaviour the pipeline had before this stage, and the private row stays fully
 * recallable in-box via the keyword/FTS doorway (#79). A local LLM (the
 * deterministic fake) may split a private memory in-process. Always returns at
 * least one object for non-empty input (the provider guarantees it), so the
 * caller always has something to encode.
 *
 * Exported so the regression test can prove a third-party LLM's `segment` is
 * NEVER called with a private memory's text (§2.2 / #112 AC).
 */
export async function segmentForEncode(
  provider: LlmProvider,
  memory: { isPrivate: boolean; text: string },
): Promise<string[]> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.split-skipped' },
      'private memory excluded from third-party multi-object split (privacy fence #112)',
    );
    const trimmed = memory.text.trim();
    return trimmed ? [trimmed] : [];
  }
  return provider.segment(memory.text);
}

/**
 * Type-classifier stage (#96, §11.7): classify the capture into one of the 5
 * modeled types on the cheap (`fast`) model class — REPLACING the capture-time
 * hardcoded `episodic`. `type` drives §06 half-life and §05 ranking, so this
 * runs BEFORE scoring (heat is f(type)) and BEFORE reminder arming (the
 * deterministic future-time rule in `maybeArmReminder` is the authoritative
 * `prospective` override, applied AFTER — the model fills the rest). Privacy-
 * fenced (#112) via {@link classifyForEncode}: a private memory's text is never
 * sent to a third-party classifier (it keeps its current type). Idempotent on
 * `memoryId`: we only stamp + bump the version trail when the classified type
 * actually differs from the row's current type, so a re-encode that lands on the
 * same type causes no version churn. Returns the type in effect after this stage
 * (the classified type, or the unchanged current type when fenced/equal) so the
 * downstream scoring stage derives heat from the right half-life without a re-read.
 */
async function classifyType(
  memoryId: string,
  currentType: MemoryType,
  text: string,
  isPrivate: boolean,
): Promise<MemoryType> {
  const classified = await classifyForEncode(resolveIngest().provider, { isPrivate, text });
  if (classified === null || classified === currentType) return currentType;
  await memoryRepository.setTypeWithProvenance(memoryId, classified);
  logger.info({ memoryId, from: currentType, to: classified }, 'encode: memory type classified (#96)');
  return classified;
}

/**
 * Extract the per-type `typeAttrs` payload for encode (#100, §11.7) — UNLESS the
 * privacy fence (#112, ADR-0003) blocks it. Per-type attribute extraction is an
 * off-box LLM call (the `fast` class, via the model router), so a private
 * memory's text must never reach a third-party model: with a third-party
 * provider we DON'T extract attrs and return `{}` (the row keeps its current
 * payload — the same conservative default the column held before this stage). A
 * local LLM (the deterministic fake) may extract in-process. The returned
 * payload always validates against `memoryTypeAttrsFor(type)` (the provider
 * guarantees it; the caller re-validates before persist as belt-and-braces).
 *
 * `prospective` never reaches here: its `typeAttrs` are owned by the
 * deterministic reminder-arm override (`maybeArmReminder`), so the caller skips
 * this stage for a prospective type — the `type` argument excludes it.
 *
 * Exported so the regression test can prove a third-party LLM's
 * `extractTypeAttrs` is NEVER called with a private memory's text (§2.2 / #112 AC).
 */
export async function extractTypeAttrsForEncode(
  provider: LlmProvider,
  type: Exclude<MemoryType, 'prospective'>,
  memory: { isPrivate: boolean; text: string },
): Promise<MemoryTypeAttrs> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.type-attrs-skipped' },
      'private memory excluded from third-party type-attribute extraction (privacy fence #112)',
    );
    return {};
  }
  return provider.extractTypeAttrs(type, memory.text);
}

/**
 * Whether a parsed `typeAttrs` payload carries any EXTRACTED information, vs. only
 * the sub-schema's empty-array defaults (e.g. semantic `sourceMemoryIds: []`,
 * episodic `participants: []`). A field counts as meaningful when it is a
 * non-empty string, a finite number (valence/arousal include 0/negatives), a
 * boolean, or a non-empty array. Used by {@link populateTypeAttrs} to avoid a
 * version/provenance bump for a signal-less capture.
 */
function hasMeaningfulAttrs(attrs: MemoryTypeAttrs): boolean {
  return Object.values(attrs).some((v) => {
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'string') return v.trim().length > 0;
    return typeof v === 'number' || typeof v === 'boolean';
  });
}

/**
 * Per-type attribute stage (#100, §11.7): AFTER classification (#96), populate the
 * `typeAttrs` payload that matches the classified `type` — episodic
 * `participants`/`location`/`eventTime`, semantic `subject`/`predicate`,
 * emotional `valence`/`arousal`, procedural `steps`. Extracted on the cheap
 * (`fast`) model class through the router, privacy-fenced (#112) via
 * {@link extractTypeAttrsForEncode}. The payload is re-validated against
 * `memoryTypeAttrsFor(type)` before persist (belt-and-braces; `{}` is always
 * valid — defaults fill over time), then persisted with a bumped `version` +
 * `provenance.history` entry like the classify stage.
 *
 * `prospective` is SKIPPED entirely: its `typeAttrs` are owned by the
 * deterministic reminder-arm override (`maybeArmReminder`, applied later), which
 * writes `{ triggerSpec, fireState }`. Populating it here would race that
 * authoritative payload — so the encoder leaves prospective attrs to the arm step.
 *
 * Idempotent on `memoryId`: the extractor is deterministic (fake) / grounded
 * (real), so a re-encode of an unchanged capture re-derives the same payload; an
 * EMPTY payload (`{}`) is not persisted, so a signal-less note causes no version churn.
 */
async function populateTypeAttrs(
  memoryId: string,
  type: MemoryType,
  text: string,
  isPrivate: boolean,
): Promise<void> {
  // Prospective attrs are the reminder-arm override's job — never the model's.
  if (type === 'prospective') return;

  const raw = await extractTypeAttrsForEncode(resolveIngest().provider, type, { isPrivate, text });

  // Belt-and-braces: re-validate against the type's sub-schema before persist so
  // a schema-violating payload can never be written (the invariant the issue asks
  // for). A validation failure degrades to `{}` — always valid, never persisted.
  const parsed = memoryTypeAttrsFor(type).safeParse(raw);
  const typeAttrs: MemoryTypeAttrs = parsed.success ? (parsed.data as MemoryTypeAttrs) : {};

  // Skip the write when NOTHING meaningful was extracted — the sub-schemas fill
  // empty-array defaults (e.g. semantic `sourceMemoryIds: []`) on parse, so an
  // "empty" payload is one whose every field is absent or an empty array. Writing
  // a defaults-only payload would churn `version`/provenance for no information.
  if (!hasMeaningfulAttrs(typeAttrs)) return;

  await memoryRepository.setTypeAttrsWithProvenance(memoryId, typeAttrs);
  logger.info({ memoryId, type }, 'encode: per-type typeAttrs populated (#100)');
}

/**
 * Summarize stage + re-embed off the summary (#97, §04/§11). Distils `text`
 * into a structured `summary` (cheap model), records it with a bumped `version`
 * and a `provenance.history` entry (cause 'summarize'), then embeds the SUMMARY
 * — not the raw text — so the FTS source (#79) and recall reconstruction source
 * (#80) are the same field recall reads.
 *
 * Both off-box steps run behind the privacy fence (#112): a private memory's
 * text reaches neither a third-party LLM ({@link summarizeForEncode}) nor a
 * third-party embedder ({@link embedForEncode}) — it stays recallable via the
 * in-Postgres keyword/FTS doorway (#79).
 *
 * Embedding cache (§12 L2): we key the embed on `sha256(summary)`. If that hash
 * equals the row's stored `content_hash`, the summary is unchanged since the
 * last embed, so we SKIP the embed call entirely (cache hit) — re-encoding an
 * unchanged capture costs no provider call and leaves the vector intact.
 * Returns whether an embed call was issued (false = cache hit / fenced), for observability.
 */
async function summarizeAndEmbed(
  memoryId: string,
  text: string,
  isPrivate: boolean,
): Promise<{ embedded: boolean }> {
  // Cheap-model summarize stage (privacy-fenced, #112). The summary is the new embed source.
  const summary = await summarizeForEncode(resolveIngest().provider, { isPrivate, text });
  await memoryRepository.setSummaryWithProvenance(memoryId, summary);

  // §12 L2 cache key: same summary → same hash → skip the embed.
  const contentHash = createHash('sha256').update(summary).digest('hex');
  const storedHash = await memoryRepository.getContentHash(memoryId);
  if (storedHash === contentHash) {
    logger.debug({ memoryId }, 'encode: summary unchanged — skipping re-embed (cache hit)');
    return { embedded: false };
  }

  // Embed the SUMMARY (not raw text), privacy-fenced (#112), and persist vector + hash together.
  const vector = await embedForEncode(getEmbeddingProvider(), { isPrivate, text: summary });
  if (vector) {
    await memoryRepository.setEmbedding(memoryId, vector, contentHash);
  }
  return { embedded: vector !== null };
}

/**
 * Extraction stage (#98): pull structured `entities[]` + `tags[]` from the
 * cleaned `text` on the cheap (fast) model class and persist them. Entities are
 * typed graph-node candidates `{ key, text, role, resolved }` for the
 * associative-graph doorway (#79); tags are lowercased salient keywords. The
 * extractor is deterministic (fake) / grounded (real), so a re-encode overwrites
 * with the same values — idempotent on `memoryId`. Privacy-fenced (#112): a
 * private memory's text is never sent to a third-party extractor.
 */
async function extractEntitiesAndTags(
  memoryId: string,
  userId: string,
  text: string,
  isPrivate: boolean,
  extraTags: string[] = [],
): Promise<{ entities: Entity[]; tags: string[] }> {
  const { entities, tags } = await extractForEncode(resolveIngest().provider, { isPrivate, text });
  // The attention gate (#101) may flag a borderline capture `low_confidence`;
  // append those tags here (de-duped) so the gate's verdict survives this stage's
  // overwrite of the tags column.
  const merged = [...tags, ...extraTags.filter((t) => !tags.includes(t))];
  await memoryRepository.setEntitiesAndTags(memoryId, entities, merged);
  // Graph doorway γ fan-out (#138, ADR-0004 §05.3 γ): populate the normalized
  // entity nodes + memory↔entity edges from the just-extracted `entities[]` so
  // the associative walk (`searchByGraph`) has an indexed edge surface. Owner
  // travels in from the encode job payload (#110). Idempotent on `memoryId`
  // (delete+reinsert this memory's edges), so a re-encode of an unchanged
  // capture leaves node/edge counts stable. A privacy-fenced `[]` (#112) simply
  // syncs no edges — no special-casing. `links[]` jsonb is NOT touched here.
  await memoryRepository.syncEntityGraph(userId, memoryId, entities);
  // Returned so the scoring stage (#99) can reuse these signals — entity density
  // for salience, entity/tag agreement for confidence — without extracting twice.
  return { entities, tags: merged };
}

/**
 * Scoring stage (#99): derive a REAL `salience` + `confidence` (replacing the
 * capture-time `0.6`/`0.7` stubs) plus a suggested forgetting TTL, then persist
 * them with a recomputed `heat`/`tier`. Pure + in-process (see {@link scoreMemory}):
 * every signal is a feature of the capture's own text or the #98 extraction
 * result threaded in here — NO off-box call, so this stage needs NO privacy
 * fence (unlike summarize/extract/embed). Runs AFTER extraction so it can reuse
 * its `entities[]`/`tags[]` rather than re-deriving them, and before reminder
 * arming. Deterministic, so a re-encode overwrites with identical values.
 */
async function scoreSalienceConfidence(
  memoryId: string,
  type: Memory['type'],
  text: string,
  capturedAt: string,
  extraction: { entities: Entity[]; tags: string[] },
): Promise<void> {
  const { salience, confidence, suggestedTtl } = scoreMemory({
    text,
    entities: extraction.entities,
    tags: extraction.tags,
  });
  // Heat is f(type, salience) (§06.1/#130): a new salience re-derives heat + its
  // tier under the memory's per-type half-life. A freshly encoded row has been
  // accessed 0ms ago with access_count 1 (the capture).
  const heat = computeHeat({ type, lastAccessedMsAgo: 0, accessCount: 1, salience });
  // Resolve the suggested ISO-8601 duration onto the existing absolute `ttlAt`
  // column off the capture time (no new column/migration, #99) — null = keep.
  const ttlAt = resolveTtl(suggestedTtl, new Date(capturedAt));
  await memoryRepository.setSalienceConfidence(memoryId, {
    salience,
    confidence,
    heat,
    tier: tierForHeat(heat),
    ttlAt,
  });
}

/**
 * Attention gate (#101, §04.4): the verdict for the capture under encode.
 *  - `removed`  — a CLEAR self-cancel command or a CLEAR near-dup (≥0.94): this
 *                 capture was tombstoned (reversibly). The pipeline short-circuits.
 *  - `flagged`  — a BORDERLINE capture (weak filler signal): KEPT, but the
 *                 `low_confidence` tag must be appended to its tags downstream.
 *  - `kept`     — a normal capture: proceed unchanged.
 */
type GateVerdict = 'removed' | 'flagged' | 'kept';

/**
 * Attention gate stage (#101): drop filler/self-cancels and fold near-duplicates
 * so the corpus stays clean — biased HARD to KEEP. Runs AFTER summarize+embed so
 * the near-dup rule has this memory's vector to compare, and BEFORE
 * extract/score/arm so a removed capture never wastes that work (and a
 * self-cancel command is never armed as a reminder).
 *
 * Pure + in-process: text matching plus cosine over ALREADY-STORED vectors. No
 * off-box call → NO #112 privacy fence is needed. A private memory may have NO
 * embedding (its embed was fenced/skipped, see {@link embedForEncode}); the
 * near-dup rule then simply finds no comparable vector and skips the fold — we
 * never fold without a vector.
 *
 * Rules (only a CLEAR signal removes a memory; everything else is kept):
 *  1. Self-cancel: if the WHOLE text is a tight self-cancel command ("scratch
 *     that"), tombstone the immediately-prior active capture by the same user,
 *     then tombstone this command itself (it's a command, not a memory). No prior
 *     capture → keep this one (no-op, never error).
 *  2. Near-duplicate: if this memory's embedding has cosine ≥ 0.94 to an EARLIER
 *     active capture by the same user within the last 5 minutes, fold — tombstone
 *     THIS (newer) memory and bump the EARLIER one's salience (heat/tier
 *     recomputed). Earliest qualifying match wins. No embedding → skip.
 *  3. When in doubt, keep: a borderline capture (weak filler signal) is KEPT and
 *     flagged `low_confidence`. We NEVER silently drop a real memory.
 */
async function runAttentionGate(memory: Memory): Promise<GateVerdict> {
  // ---- Rule 1: self-cancel command ("scratch that", …) ---------------------
  if (isSelfCancel(memory.text)) {
    // Tombstone the immediately-prior active capture by the same user, if any.
    const prior = await memoryRepository.findPriorActive(
      memory.userId,
      new Date(memory.createdAt),
    );
    if (prior) {
      await memoryRepository.tombstone(memory.userId, prior.id);
    }
    // The self-cancel utterance is a command, not a memory — tombstone it too.
    await memoryRepository.tombstone(memory.userId, memory.id);
    logger.info(
      { event: 'attention-gate.self-cancel', memoryId: memory.id, cancelled: prior?.id ?? null },
      'self-cancel command tombstoned prior capture (#101)',
    );
    return 'removed';
  }

  // ---- Rule 2: near-duplicate fold (cosine ≥ 0.94 within 5 min) ------------
  // Read this memory's own (already-stored) embedding. A private/fenced memory
  // may have none → we skip the fold entirely (never fold without a vector).
  const myVector = await memoryRepository.getEmbedding(memory.userId, memory.id);
  if (myVector) {
    const createdAt = new Date(memory.createdAt);
    const since = new Date(createdAt.getTime() - NEAR_DUP_WINDOW_MS);
    // Earlier active captures (earliest first) within the window that have a vector.
    const candidates = await memoryRepository.findRecentActiveWithEmbedding(
      memory.userId,
      memory.id,
      since,
      createdAt,
    );
    for (const candidate of candidates) {
      if (cosineSimilarity(myVector, candidate.embedding) >= NEAR_DUP_COSINE_THRESHOLD) {
        // Fold into the EARLIER memory: bump its salience (clamped ≤ 1) and
        // re-derive heat/tier so ranking stays in sync, then tombstone THIS one.
        const earlier = await memoryRepository.findById(memory.userId, candidate.id);
        if (earlier) {
          const bumped = Math.min(1, earlier.salience + 0.1);
          const heat = computeHeat({
            type: earlier.type,
            lastAccessedMsAgo: 0,
            accessCount: 1,
            salience: bumped,
          });
          await memoryRepository.bumpSalience(earlier.id, {
            salience: bumped,
            heat,
            tier: tierForHeat(heat),
          });
        }
        await memoryRepository.tombstone(memory.userId, memory.id);
        logger.info(
          { event: 'attention-gate.near-dup', memoryId: memory.id, foldedInto: candidate.id },
          'near-duplicate folded into earlier capture (#101)',
        );
        return 'removed';
      }
    }
  }

  // ---- Rule 3: when in doubt, KEEP (flag weak filler as low_confidence) ----
  // A pure-filler utterance ("ok", "um") is a weak/ambiguous signal — we do NOT
  // drop it (it could be a real fragment). We keep it and flag it low_confidence
  // so ranking can discount it. Everything else is a normal keep.
  if (isFiller(memory.text)) {
    logger.info(
      { event: 'attention-gate.low-confidence', memoryId: memory.id },
      'borderline capture kept and flagged low_confidence (#101)',
    );
    return 'flagged';
  }

  return 'kept';
}

/**
 * Multi-object split stage (#102, §04.5): "the encoder is a splitter, not a
 * labeller". One human sentence often bundles several distinct memories — an
 * event, a durable fact, an intention with a deadline. This stage runs FIRST in
 * the pipeline (before classify/typeAttrs/summary/embed/arm): it splits `text`
 * into its N object drafts on the FAST model class (privacy-fenced, #112), then
 *  - index 0 REUSES the row already under encode: its `text` is set to slice 0,
 *    while `origin_text` retains the full raw capture so recall can reconstruct
 *    context;
 *  - indices 1..N-1 are inserted as NEW sibling rows sharing the one
 *    `parent_capture` + `origin_text`, with DETERMINISTIC ids
 *    `uuid5(parent_capture, n)` and `ON CONFLICT DO NOTHING` (object-level
 *    idempotency, ADR-0001 §3 — a replay re-derives the same ids and inserts
 *    nothing), each ENQUEUED so it runs the remaining encode stages
 *    independently (its own type, embed, schedule, lifetime).
 *
 * `text` is threaded in (not re-read) so the voice path can split off the FRESH
 * transcript (`memory.text` there is the stale placeholder). Returns the text the
 * CURRENT row should continue encoding with — slice 0 when it split, else the
 * unchanged input (the N=1 single-object case, which preserves the pre-#102
 * pipeline and does no fan-out). A row with no `parent_capture` (a pre-#102
 * backfilled row) never fans out — we can't mint stable child ids without it.
 *
 * Idempotent on `memoryId` (AC2): the fake segmenter is deterministic and the
 * child ids are `uuid5`-stable, so a re-encode re-derives the same slices + ids
 * and the `ON CONFLICT DO NOTHING` inserts collapse to no-ops.
 */
async function runSplit(memory: Memory, text: string): Promise<string> {
  const objects = await segmentForEncode(resolveIngest().provider, {
    isPrivate: memory.isPrivate,
    text,
  });

  // N ≤ 1: single-object capture — the pre-#102 path. Backfill origin_text ONLY
  // when it is not already set (the voice path leaves it null until the
  // transcript lands; a split SIBLING re-encoding itself already carries the full
  // capture's origin_text from its parent — never clobber it with its own slice).
  const first = objects[0] ?? text;
  if (objects.length <= 1) {
    if (memory.originText === null) {
      await memoryRepository.setSplitText(memory.id, first, text);
    }
    return first;
  }

  // A pre-#102 row without a parent_capture can't mint stable child ids — keep it
  // a single object (never fan out onto random ids that a replay couldn't match).
  if (!memory.parentCapture) {
    logger.warn(
      { memoryId: memory.id },
      'multi-object split skipped: row has no parent_capture (#102)',
    );
    if (memory.originText === null) {
      await memoryRepository.setSplitText(memory.id, first, text);
    }
    return first;
  }

  const parentCapture = memory.parentCapture;

  // Index 0 reuses THIS row: its own text becomes slice 0; origin_text keeps the
  // full capture so recall can reconstruct context across the siblings.
  await memoryRepository.setSplitText(memory.id, first, text);

  // Indices 1..N-1: independent sibling objects. Deterministic ids + ON CONFLICT
  // DO NOTHING make the fan-out idempotent under replay (AC2). Each is enqueued
  // so it runs the remaining encode stages on its own (type/embed/schedule).
  const capturedAt = memory.createdAt;
  for (let n = 1; n < objects.length; n++) {
    const sliceText = objects[n]!;
    // A fresh child starts from the same capture-time defaults capture uses — the
    // async stages (classify/score/…) will refine them per its own slice text.
    const salience = 0.6;
    const type: MemoryType = 'episodic';
    const heat = computeHeat({ type, lastAccessedMsAgo: 0, accessCount: 1, salience });
    const nowIso = new Date().toISOString();
    const child: Memory = {
      ...memory,
      id: childObjectId(parentCapture, n),
      parentCapture,
      originText: text,
      type,
      status: 'active',
      encodeState: 'pending',
      rawText: sliceText,
      text: sliceText,
      summary: null,
      heat,
      tier: tierForHeat(heat),
      salience,
      confidence: 0.7,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      // A fresh provenance origin for the child; it derives from the same capture.
      provenance: { origin: memory.provenance.origin, history: [] },
      typeAttrs: {},
      version: 1,
      encoderVersion: 0,
      updatedAt: nowIso,
      lastAccessedAt: null,
      heatAt: null,
      tierChangedAt: null,
      createdAt: capturedAt,
    };
    const inserted = await memoryRepository.insertChild(child);
    // Enqueue the child so it runs the remaining stages independently. On a replay
    // the row already exists (ON CONFLICT), and re-enqueue is safe: the encode job
    // is keyed on memoryId (singletonKey) and each stage is idempotent.
    if (inserted) enqueueEncode(inserted.id, memory.userId);
  }

  logger.info(
    { memoryId: memory.id, parentCapture, objectCount: objects.length },
    'encode: capture split into N objects (#102)',
  );
  return first;
}

/**
 * The encode work: advance state, summarize + embed, mark encoded. Idempotent —
 * a retry/re-run on an unchanged capture re-derives the same summary, hits the
 * content-hash cache and skips re-embedding. Exported so the encode pipeline is
 * unit-testable in-process (the worker normally runs it off pg-boss).
 */
export async function runEncode(memoryId: string, userId: string): Promise<void> {
  // pending → encoding (we're now working on it).
  await memoryRepository.updateEncodeState(memoryId, 'encoding');

  const fetched = await memoryRepository.findById(userId, memoryId);
  if (!fetched) return; // tombstoned or gone before encode ran — nothing to do.

  // #102 (§04.5): split the capture into its N object drafts FIRST — before any
  // per-object stage — so each object is classified/embedded/scheduled/forgotten
  // independently. This row becomes object index 0 (its `text` is set to slice 0,
  // `origin_text` retains the full capture); siblings 1..N-1 are inserted +
  // enqueued to run this same pipeline on their own. Returns the text THIS row
  // continues with; the N=1 case returns it unchanged (no fan-out). All remaining
  // stages run over `memory` with the post-split slice text.
  const objectText = await runSplit(fetched, fetched.text);
  const memory: Memory = { ...fetched, text: objectText, originText: fetched.text };

  // #97: summarize off the cleaned text, then embed the summary (skipping the
  // embed when the summary is unchanged — see summarizeAndEmbed). Both off-box
  // steps are privacy-fenced for private rows (#112).
  await summarizeAndEmbed(memoryId, memory.text, memory.isPrivate);

  // #101: attention gate — drop clear filler/self-cancels and fold near-dups
  // (reversibly, via tombstone), biased hard to KEEP. Runs AFTER embed (the
  // near-dup rule needs this memory's vector) and BEFORE extract/score/arm so a
  // removed capture never wastes that work. A `removed` verdict short-circuits
  // the rest of the pipeline (the row is now tombstoned); a `flagged` verdict
  // keeps the capture but tags it `low_confidence`.
  const verdict = await runAttentionGate(memory);
  if (verdict === 'removed') {
    await memoryRepository.markEncoded(memoryId, CURRENT_ENCODER_VERSION);
    return;
  }
  const gateTags = verdict === 'flagged' ? [LOW_CONFIDENCE_TAG] : [];

  // #96: classify the memory type on the FAST model class (privacy-fenced),
  // replacing the capture-time hardcoded `episodic`. Runs BEFORE scoring (heat is
  // f(type)) and BEFORE reminder arming (the deterministic future-time rule is
  // the authoritative `prospective` override, applied below). Returns the type in
  // effect so scoring uses the right half-life without re-reading the row.
  const classifiedType = await classifyType(memoryId, memory.type, memory.text, memory.isPrivate);

  // #98: extract structured entities[]/tags[] off the cleaned text — graph
  // nodes for the associative-graph doorway (#79). Runs after summarize/embed
  // and before reminder arming.
  const extraction = await extractEntitiesAndTags(
    memoryId,
    userId,
    memory.text,
    memory.isPrivate,
    gateTags,
  );

  // #99: derive real salience + confidence (+ suggested TTL) from the text and
  // the #98 extraction signals, replacing the capture-time 0.6/0.7 stubs. Uses
  // the #96 classified type so heat buckets under the right per-type half-life.
  await scoreSalienceConfidence(memoryId, classifiedType, memory.text, memory.createdAt, extraction);

  // #100: populate the per-type `typeAttrs` payload that matches the #96
  // classified type (episodic/semantic/emotional/procedural). Runs AFTER
  // classification (it needs the settled type) and BEFORE reminder arming — a
  // `prospective` type is SKIPPED here because the arm step below owns its attrs.
  await populateTypeAttrs(memoryId, classifiedType, memory.text, memory.isPrivate);

  // #9 "one dumb rule": if this reads like an intention with a future time,
  // classify it prospective, arm the trigger, and schedule a durable reminder.
  // This is the HIGH-PRECISION deterministic override (#96): it wins over the
  // model's guess whenever a concrete future time is parsed.
  await maybeArmReminder(memory);

  // encoding → encoded (done).
  await memoryRepository.markEncoded(memoryId, CURRENT_ENCODER_VERSION);
}

/**
 * Best-effort delete of the transient upload file. Text-only storage (#46): we
 * never persist the audio blob, so once STT has read it the file must go — even
 * on the failure path. ENOENT is ignored; any other error is logged, never
 * thrown, so cleanup can't break the encode flow.
 */
async function discardAudio(audioPath: string, memoryId: string): Promise<void> {
  try {
    await rm(audioPath, { force: true });
  } catch (error) {
    logger.warn({ err: error, memoryId, audioPath }, 'failed to discard temp audio');
  }
}

/**
 * Voice encode work (#6): transcribe the uploaded audio, update the memory
 * text, then run the same embed + markEncoded flow as text capture. The temp
 * upload is read by STT and then deleted in a `finally` — cleaned up even when
 * STT fails (text-only storage, #46). Idempotent on `memoryId`.
 */
async function runVoiceEncode(memoryId: string, audioPath: string, userId: string): Promise<void> {
  try {
    // pending → encoding (we're now working on it).
    await memoryRepository.updateEncodeState(memoryId, 'encoding');

    // #6: transcribe the audio. Real when GROQ_API_KEY is set, else a fake.
    const transcriber = getTranscriptionProvider();
    const transcript = await transcriber.transcribe(audioPath);
    await memoryRepository.updateText(memoryId, transcript);

    const fetched = await memoryRepository.findById(userId, memoryId);
    if (!fetched) return; // tombstoned before encode completed.

    // #102 (§04.5): split the FRESH transcript into its N object drafts FIRST
    // (same slot/contract as the text path). `memory.text` on the fetched row is
    // the stale placeholder, so the split source is `transcript`; this row becomes
    // object index 0 (text ← slice 0, origin_text ← full transcript), siblings are
    // inserted + enqueued. `objectText` is what THIS row continues encoding with.
    const objectText = await runSplit({ ...fetched, text: transcript }, transcript);
    const memory: Memory = { ...fetched, text: objectText, originText: transcript };

    // #97: summarize off the post-split object text, then embed the summary (with
    // the same skip-re-embed cache as the text path). Both off-box steps are
    // privacy-fenced for private rows (#112).
    await summarizeAndEmbed(memoryId, memory.text, memory.isPrivate);

    // #101: attention gate on the object text. Same slot/contract as the text
    // path: after embed, before extract/score/arm; a `removed` verdict
    // short-circuits the rest.
    const verdict = await runAttentionGate(memory);
    if (verdict === 'removed') {
      await memoryRepository.markEncoded(memoryId, CURRENT_ENCODER_VERSION);
      return;
    }
    const gateTags = verdict === 'flagged' ? [LOW_CONFIDENCE_TAG] : [];

    // #96: classify the memory type off the object text on the FAST model class
    // (privacy-fenced), replacing the capture-time hardcoded `episodic`. Same
    // slot/contract as the text path: before scoring + reminder arming.
    const classifiedType = await classifyType(memoryId, memory.type, memory.text, memory.isPrivate);

    // #98: extract entities[]/tags[] off the object text (same stage as the text path).
    const extraction = await extractEntitiesAndTags(
      memoryId,
      userId,
      memory.text,
      memory.isPrivate,
      gateTags,
    );

    // #99: derive real salience + confidence (+ suggested TTL) off the object text
    // + extraction signals, replacing the capture-time 0.6/0.7 stubs. Uses the #96
    // classified type for the right per-type half-life.
    await scoreSalienceConfidence(memoryId, classifiedType, memory.text, memory.createdAt, extraction);

    // #100: populate the per-type `typeAttrs` payload off the object text (same
    // stage/contract as the text path; prospective is skipped — the arm step below
    // owns its attrs).
    await populateTypeAttrs(memoryId, classifiedType, memory.text, memory.isPrivate);

    // #9 "one dumb rule": arm a reminder if the object text reads like an
    // intention with a future time.
    await maybeArmReminder(memory);

    // encoding → encoded (done).
    await memoryRepository.markEncoded(memoryId, CURRENT_ENCODER_VERSION);
  } finally {
    // Discard the temp audio whether STT succeeded or threw — we keep only the
    // transcript, never the blob.
    await discardAudio(audioPath, memoryId);
  }
}

let workerStarted = false;

/**
 * Register the encode workers against the running pg-boss instance so the
 * process drains the durable queues. Idempotent: calling it more than once is a
 * no-op. The worker handler receives a batch (array) of jobs; we process each.
 *
 * On a job error pg-boss retries it (up to `retryLimit`, with backoff). We do
 * NOT mark the row `failed` — leaving it `encoding` lets a retry pick it up
 * without losing the durable capture; only an exhausted job lands in failed
 * pg-boss state.
 */
export async function startEncodeWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  const boss = await getBoss();
  const workOptions = { pollingIntervalSeconds: pollingIntervalSeconds() };

  // Route the async encode through the multi-agent supervisor (#250, ADR-0009):
  // intent=capture → encoder agent → runEncode, so capture (the 40× volume path)
  // debits a per-request budget and emits hop traces like every other intent.
  // Imported DYNAMICALLY at the call site to break the static import cycle
  // (encode-queue → supervisor → agents/index → encode-queue). Behaviour-preserving:
  // supervisedCapture re-raises a degraded encoder so pg-boss retries exactly as
  // the pre-flip inline `runEncode` throw did.
  const { supervisedCapture } = await import('../../platform/agents/supervisor.js');

  await boss.work<EncodeJob>(
    ENCODE_QUEUE,
    workOptions,
    async (jobs: Job<EncodeJob>[]) => {
      for (const job of jobs) {
        await supervisedCapture({ userId: job.data.userId, payload: job.data });
      }
    },
  );

  await boss.work<VoiceEncodeJob>(
    VOICE_ENCODE_QUEUE,
    workOptions,
    async (jobs: Job<VoiceEncodeJob>[]) => {
      for (const job of jobs) {
        await runVoiceEncode(job.data.memoryId, job.data.audioPath, job.data.userId);
      }
    },
  );

  logger.info('encode queue worker started');
}

/**
 * Gracefully stop pg-boss (drains/cancels workers, closes its pool). Call on
 * SIGINT/SIGTERM and in test teardown so vitest exits cleanly with no orphaned
 * handles. Replaces the Phase-0 `drainEncodes()` hack — durability now lives in
 * Postgres, so there is nothing in-process to await.
 */
export async function stopEncodeQueue(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  workerStarted = false;

  // pg-boss `stop()` returns before shutdown completes; the connection pool
  // (and its maintenance timers) is only torn down when the `stopped` event
  // fires. Await that so vitest exits with no orphaned handles. A short
  // fallback guards against the event never arriving.
  const stopped = new Promise<void>((resolve) => {
    boss.once('stopped', () => resolve());
    setTimeout(resolve, 5_000).unref();
  });
  // graceful:true lets an in-flight encode finish before the worker stops (clean
  // SIGTERM); close:true tears down the connection pool so no socket/timer
  // outlives the process.
  await boss
    .stop({ graceful: true, close: true })
    .catch((error: unknown) => logger.warn({ err: error }, 'error stopping pg-boss'));
  await stopped;
}
