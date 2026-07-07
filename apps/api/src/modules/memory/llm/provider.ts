/**
 * Recall LLM provider seam (#5). The single Recall agent embeds the query, does
 * ANN retrieval over pgvector, then hands the top contexts to an LLM to compose
 * a GROUNDED answer. Providers are tiny and dependency-free (global `fetch`);
 * the factory picks the real Claude provider when an API key is present, else a
 * deterministic local fake so dev/CI/tests run offline and reproducibly.
 *
 * § 13.5: citations are the one thing never fakeable — the provider only ever
 * reports which of the PROVIDED context ids it used; the caller maps those back
 * to real retrieved memories. A provider can never invent a memory id.
 */
import type {
  ConversationTurn,
  Entity,
  EntityRole,
  MemoryType,
  MemoryTypeAttrs,
} from '@thebrain/types';
import { ENTITY_ROLES, MEMORY_TYPES, memoryTypeAttrsFor } from '@thebrain/types';

/** The closed role set, as a Set for O(1) validation of model output. */
const ROLE_SET = new Set<string>(ENTITY_ROLES);

/** Normalize a surface form to a stable graph-node slug (lowercase, spaces→'-'). */
function entitySlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * Defensively parse a real model's extraction response into
 * `{ entities, tags }` (#98). Shared by the Claude + OpenAI providers so the
 * "never invent / never crash" contract is one pure, unit-testable function.
 * Tolerates surrounding prose/fences by extracting the first JSON object.
 * Each entity is accepted only if it has a non-empty `text` and a role in the
 * CLOSED {@link ENTITY_ROLES} set (unknown roles are dropped); `key` falls back
 * to a slug of `text`; `resolved` is forced false (no canonical store yet, #79).
 * Tags are coerced to lowercased non-empty strings. A non-object/parse failure
 * yields empty arrays rather than throwing.
 */
export function parseExtractResponse(text: string): { entities: Entity[]; tags: string[] } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return { entities: [], tags: [] };

  let obj: { entities?: unknown; tags?: unknown };
  try {
    obj = JSON.parse(text.slice(start, end + 1)) as { entities?: unknown; tags?: unknown };
  } catch {
    return { entities: [], tags: [] };
  }

  const entities: Entity[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj.entities)) {
    for (const raw of obj.entities) {
      if (typeof raw !== 'object' || raw === null) continue;
      const e = raw as { key?: unknown; text?: unknown; role?: unknown };
      const surface = typeof e.text === 'string' ? e.text.trim() : '';
      const role = typeof e.role === 'string' ? e.role : '';
      if (!surface || !ROLE_SET.has(role)) continue; // never invent untyped entities
      const key =
        typeof e.key === 'string' && e.key.trim() ? entitySlug(e.key) : entitySlug(surface);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      entities.push({ key, text: surface, role: role as EntityRole, resolved: false });
    }
  }

  const tags: string[] = [];
  const seenTags = new Set<string>();
  if (Array.isArray(obj.tags)) {
    for (const raw of obj.tags) {
      if (typeof raw !== 'string') continue;
      const tag = raw.trim().toLowerCase();
      if (!tag || seenTags.has(tag)) continue;
      seenTags.add(tag);
      tags.push(tag);
    }
  }

  return { entities, tags };
}

/**
 * How the §05.5 reconstruct node answers (from the retrieval plan, #140): one
 * pinpoint fact vs. a roll-up over many memories. Structurally identical to the
 * planner's `ReconstructMode` — kept here too so the LLM seam has no dependency
 * on the recall module above it.
 */
export type ReconstructMode = 'single_answer' | 'cluster_summary';

/**
 * One piece of top-k reranked evidence handed to reconstruction (§05.5). The
 * `summary` is the grounding text (#79); `timestamp` lets the model attribute
 * "on May 2 you noted…"; `raw` (optional) is the original capture, supplied when
 * a verbatim quote (a number, a name) must be reproduced exactly.
 */
export interface ReconstructEvidence {
  /** The memory object id — the citation key the model emits as `[id]`. */
  id: string;
  /** The reranked summary the answer is grounded in. */
  summary: string;
  /** ISO-8601 capture time, for temporal attribution. Optional. */
  timestamp?: string;
  /** The original capture text, for verbatim quotes. Optional. */
  raw?: string;
}

/** A grounded reconstruction: prose with inline `[id]` citations + the ids cited. */
export interface ReconstructResult {
  /** The answer, every factual span carrying a `[id]` citation (§05.5). */
  answer: string;
  /** The evidence ids actually cited — a subset of the provided ids (never invented). */
  citedIds: string[];
}

/**
 * Extract the evidence ids an answer cites, keeping ONLY `[id]` tokens that are
 * in `providedIds` — a pure, network-free function so the citation invariant
 * (§05.5, §13.5) is unit-testable and a hallucinated id can NEVER become a
 * citation. Deduped, in first-cited order. Shared by the real providers to
 * recover `citedIds` from inline-cited prose.
 */
export function extractCitedIds(answer: string, providedIds: string[]): string[] {
  const provided = new Set(providedIds);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of answer.matchAll(/\[([^\][]+)\]/g)) {
    const id = match[1]!.trim();
    if (provided.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Format top-k evidence as the numbered list the model reconstructs from (§05.5):
 * `N. [id] (timestamp) summary` with an optional verbatim `raw:` line. Pure and
 * shared by the real providers and the recall node so the prompt shape is defined
 * once. A missing timestamp is simply omitted.
 */
export function formatReconstructEvidence(evidence: ReconstructEvidence[]): string {
  return evidence
    .map((e, i) => {
      const when = e.timestamp ? ` (${e.timestamp})` : '';
      const head = `${i + 1}. [${e.id}]${when} ${e.summary.trim()}`;
      return e.raw ? `${head}\n   raw: ${e.raw.trim()}` : head;
    })
    .join('\n');
}

/**
 * The §05.5 reconstruction system prompt, mode-aware and shared by the real
 * providers. It forces grounding: answer using ONLY the numbered evidence, put a
 * `[id]` citation on every factual span (verbatim for numbers/names, paraphrase-
 * with-attribution otherwise), and never invent. `single_answer` composes one
 * pinpoint answer; `cluster_summary` rolls up across the evidence.
 */
export function reconstructSystemPrompt(mode: ReconstructMode): string {
  const base =
    'You are a personal-memory recall assistant reconstructing an answer from the ' +
    "user's own memories. Use ONLY the numbered evidence provided — never invent facts. " +
    'Put a citation in square brackets, e.g. [m-4471], on EVERY factual span, using the ' +
    "evidence's id. Reproduce numbers and names VERBATIM (and cite them); paraphrase " +
    'everything else but still attribute it. If the evidence does not answer the ' +
    'question, say so plainly and cite nothing.';
  const modeLine =
    mode === 'cluster_summary'
      ? ' Produce a concise roll-up that synthesizes across the evidence, citing each memory it draws on.'
      : ' Produce one direct, pinpoint answer, citing the memory (or memories) it rests on.';
  return base + modeLine;
}

/** System prompt for the extraction stage, shared by the real providers (#98). */
export const EXTRACT_SYSTEM_PROMPT =
  'You are a memory encoder performing entity + keyword extraction. From the user note, ' +
  'extract the named entities and salient tags. Use ONLY information present in the note — ' +
  'never invent entities or facts. Each entity has a "role" from this CLOSED set: ' +
  `${ENTITY_ROLES.join(', ')}. ` +
  'Respond with STRICT JSON only, no prose outside it, of the form ' +
  '{"entities": [{"key": string, "text": string, "role": string, "resolved": boolean}], ' +
  '"tags": string[]}. "key" is a lowercase slug of the entity text (spaces become hyphens). ' +
  '"text" is the surface form as it appears in the note. "resolved" must be false. ' +
  'tags are lowercased salient keywords.';

/** J5 stance-classifier prompt (#201, §08.7) — CLOSED label set, strict one-word reply. */
export const STANCE_SYSTEM_PROMPT =
  'You compare two short belief statements from the same person about the same subject. ' +
  'Classify how the INCOMING belief relates to the EXISTING one, using EXACTLY one of these ' +
  'labels: agree (restates or reinforces it), refine (same stance but adds detail or narrows ' +
  'it), contradict (asserts the opposite stance). Judge ONLY from the two statements; never ' +
  'invent a third position. Respond with the single label word only — no punctuation, no prose.';

/**
 * Defensively map a model reply to a {@link BeliefStance}. Looks for the first
 * label keyword anywhere in the (lowercased) reply so trailing punctuation or a
 * stray word degrades gracefully; an unrecognizable reply falls back to `agree`
 * (the safe non-destructive default — it never triggers a supersede).
 */
export function parseStanceResponse(text: string): BeliefStance {
  const t = text.toLowerCase();
  if (/\bcontradict/.test(t)) return 'contradict';
  if (/\brefine/.test(t)) return 'refine';
  return 'agree';
}

/** The closed memory-type set, as a Set for O(1) validation of model output. */
const TYPE_SET = new Set<string>(MEMORY_TYPES);

/**
 * The encoder type-classifier result (#96): the single chosen {@link MemoryType}
 * plus a per-type confidence map (a value in [0,1] for each of the 5 modeled
 * types). `type` drives §06 half-life and §05 ranking; the per-type map is the
 * calibrated signal a downstream stage (or a future prospective/emotional
 * override) can consult without re-classifying.
 */
export interface TypeClassification {
  readonly type: MemoryType;
  readonly confidence: Readonly<Record<MemoryType, number>>;
}

/**
 * The §11.7 type-classifier system prompt (#96), shared by the real providers.
 * Forces a choice from the CLOSED 5-type set and a strict JSON reply carrying the
 * chosen type plus a per-type confidence. Classify ONLY from the note; never
 * invent a sixth type.
 */
export const CLASSIFY_SYSTEM_PROMPT =
  'You are a memory encoder classifying a personal note into EXACTLY ONE of these ' +
  'five cognitive memory types: ' +
  'episodic (a specific event that happened, e.g. "met Priya at the cafe"), ' +
  'semantic (a durable fact or belief, e.g. "Priya is allergic to peanuts"), ' +
  'prospective (an intention or future action, e.g. "call the dentist Friday"), ' +
  'emotional (an affective trace, e.g. "felt anxious before the demo"), ' +
  'procedural (a how-to or process, e.g. "the deploy runbook"). ' +
  'Judge ONLY from the note — never invent a sixth type. Respond with STRICT JSON only, ' +
  'no prose outside it, of the form {"type": string, "confidence": {"episodic": number, ' +
  '"semantic": number, "prospective": number, "emotional": number, "procedural": number}}. ' +
  '"type" MUST be one of the five labels; each confidence is a number in [0,1].';

/**
 * A flat, all-zero per-type confidence map — the neutral base a parser/heuristic
 * fills in. Pure so the classifier result always carries every modeled type.
 */
function zeroConfidence(): Record<MemoryType, number> {
  return { episodic: 0, semantic: 0, prospective: 0, emotional: 0, procedural: 0 };
}

/**
 * Defensively parse a real model's classify reply into a {@link TypeClassification}
 * (#96) — a pure, network-free function so the "never invent / never crash"
 * contract is one unit-testable place, shared by the Claude + OpenAI providers.
 * Tolerates surrounding prose/fences by extracting the first JSON object. The
 * chosen `type` is accepted only if it is in the CLOSED {@link MEMORY_TYPES} set;
 * a missing/unknown type (or a parse failure) degrades to `episodic` — the safe
 * neutral default (the same behaviour capture used to hardcode). Per-type
 * confidences are coerced to finite numbers clamped to [0,1]; anything else is 0.
 * The chosen type is floored to ≥ its own confidence... no — we do not fabricate:
 * a missing confidence for the chosen type simply stays whatever the map holds.
 */
export function parseClassifyResponse(text: string): TypeClassification {
  const fallback: TypeClassification = { type: 'episodic', confidence: zeroConfidence() };

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return fallback;

  let obj: { type?: unknown; confidence?: unknown };
  try {
    obj = JSON.parse(text.slice(start, end + 1)) as { type?: unknown; confidence?: unknown };
  } catch {
    return fallback;
  }

  const type: MemoryType =
    typeof obj.type === 'string' && TYPE_SET.has(obj.type) ? (obj.type as MemoryType) : 'episodic';

  const confidence = zeroConfidence();
  if (typeof obj.confidence === 'object' && obj.confidence !== null) {
    const raw = obj.confidence as Record<string, unknown>;
    for (const t of MEMORY_TYPES) {
      const v = raw[t];
      if (typeof v === 'number' && Number.isFinite(v)) {
        confidence[t] = Math.max(0, Math.min(1, v));
      }
    }
  }

  return { type, confidence };
}

/**
 * The §11.7 per-type attribute-extraction system prompts (#100), shared by the
 * real providers. AFTER the type is decided (#96), the encoder fills the
 * matching `typeAttrs` sub-schema (`memoryTypeAttrsFor`). Each prompt names ONLY
 * the fields that type's sub-schema owns, forbids invention (unknown → omit the
 * field), and forces a strict JSON reply. `prospective` is deliberately absent:
 * its `typeAttrs` are owned by the deterministic reminder-arm override
 * (`maybeArmReminder`), never the model — so the encoder never asks the model to
 * fill a prospective payload. Requesting one is a programming error.
 */
export const TYPE_ATTRS_SYSTEM_PROMPT: Readonly<Record<Exclude<MemoryType, 'prospective'>, string>> =
  {
    episodic:
      'You are a memory encoder extracting the structured attributes of an EPISODIC memory ' +
      '(a specific event that happened). From the note, extract ONLY what is explicitly present. ' +
      'Respond with STRICT JSON only, no prose outside it, of the form ' +
      '{"participants": string[], "location": string, "eventTime": string}. ' +
      '"participants" are the people involved (surface names as written); "location" is where it ' +
      'happened; "eventTime" is an ISO-8601 datetime IF and only if the note states a concrete time. ' +
      'Omit any field the note does not support — never invent a participant, place, or time.',
    semantic:
      'You are a memory encoder extracting the structured attributes of a SEMANTIC memory ' +
      '(a durable fact or belief) as a subject–predicate pair. From the note, extract ONLY what is ' +
      'explicitly present. Respond with STRICT JSON only, no prose outside it, of the form ' +
      '{"subject": string, "predicate": string}. "subject" is what the fact is ABOUT; "predicate" ' +
      'is what is asserted about it (e.g. "Priya is allergic to peanuts" → subject "Priya", ' +
      'predicate "is allergic to peanuts"). Omit a field you cannot ground in the note — never invent.',
    emotional:
      'You are a memory encoder extracting the structured attributes of an EMOTIONAL memory ' +
      '(an affective trace). Respond with STRICT JSON only, no prose outside it, of the form ' +
      '{"valence": number, "arousal": number, "triggerTopic": string}. "valence" is pleasantness in ' +
      '[-1, 1] (−1 very unpleasant, 0 neutral, 1 very pleasant); "arousal" is intensity in [0, 1] ' +
      '(0 calm, 1 highly activated). "triggerTopic" is what the feeling is about, IF stated. Judge ' +
      'valence and arousal ONLY from the note; omit triggerTopic if the note does not name one.',
    procedural:
      'You are a memory encoder extracting the structured attributes of a PROCEDURAL memory ' +
      '(a how-to / process). Respond with STRICT JSON only, no prose outside it, of the form ' +
      '{"steps": string[], "appliesTo": string}. "steps" is the ORDERED list of steps as stated in ' +
      'the note (preserve their order; one step per array element); "appliesTo" is what the procedure ' +
      'is for, IF stated. Use ONLY steps present in the note — never invent or reorder them.',
  };

/**
 * Defensively parse a real model's per-type attribute reply into a
 * {@link MemoryTypeAttrs} payload (#100) — a pure, network-free function so the
 * "never invent / never crash / always schema-valid" contract lives in ONE
 * unit-testable place, shared by the Claude + OpenAI providers. Tolerates
 * surrounding prose/fences by extracting the first JSON object, then validates
 * the parsed object against the type's own sub-schema (`memoryTypeAttrsFor`):
 * a payload that fails validation (out-of-range valence, wrong field types, a
 * parse failure) degrades to `{}` — always valid, defaults fill over time — so
 * the encoder never persists a schema-violating payload. `prospective` is never
 * a valid argument (its attrs are the reminder-arm override's, not the model's).
 */
export function parseTypeAttrsResponse(type: MemoryType, text: string): MemoryTypeAttrs {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return {};

  let obj: unknown;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return {};
  }

  // Drop null/undefined fields BEFORE validating: a real model commonly emits
  // `"location": null` for an absent optional, which the schema would reject —
  // treat it as "omitted" so the rest of the payload survives.
  if (typeof obj !== 'object' || obj === null) return {};
  const pruned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v !== null && v !== undefined) pruned[k] = v;
  }

  const parsed = memoryTypeAttrsFor(type).safeParse(pruned);
  return parsed.success ? (parsed.data as MemoryTypeAttrs) : {};
}

export interface LlmProvider {
  /**
   * Whether this provider sends text off-box to a third-party API. The privacy
   * fence (#112, ADR-0003) uses this to exclude private memories from the
   * encoder's third-party summarize step (#97): a private memory's text must
   * never leave the box, so it is not summarized by a third-party LLM (the raw
   * text remains its own summary and stays recallable via the in-Postgres
   * keyword/FTS doorway). The local fake is `false` — it summarizes in-process,
   * so private rows may be summarized by it.
   */
  readonly isThirdParty: boolean;

  /**
   * Answer `query` using ONLY the supplied `contexts` (retrieved memories).
   * Returns the prose answer plus the ids of the contexts it actually used.
   *
   * `history` (#55), when non-empty, is prior conversation turns prepended as
   * CONTEXT ONLY so follow-up questions resolve — it never grounds the answer
   * and never produces a citation. Grounding + citations remain strictly the
   * provided `contexts` (§ 13.5).
   */
  answer(
    query: string,
    contexts: { id: string; text: string }[],
    history?: ConversationTurn[],
  ): Promise<{ answer: string; usedIds: string[] }>;

  /**
   * Grounded reconstruction (§05.5, #143): synthesize an answer to `query` using
   * ONLY the top-k reranked `evidence`, with a `[id]` citation on every factual
   * span (verbatim for numbers/names, paraphrase-with-attribution otherwise).
   * `mode` picks a pinpoint `single_answer` vs. a `cluster_summary` roll-up (from
   * the retrieval plan). `history` (#55) is prior turns as CONTEXT ONLY — it never
   * grounds the answer and never yields a citation. Returns the prose plus the
   * `citedIds` it actually used; the ids are always a subset of the provided
   * evidence (a hallucinated id can never become a citation). Callers skip this
   * entirely on an empty corpus — reconstruction never runs on no evidence.
   */
  reconstruct(
    query: string,
    evidence: ReconstructEvidence[],
    mode: ReconstructMode,
    history?: ConversationTurn[],
  ): Promise<ReconstructResult>;

  /**
   * Encoder summarize stage (#97): distil `text` into a concise structured
   * `summary` on the cheap model class. The summary is what the encoder
   * re-embeds (it is the FTS source, #79, and the recall reconstruction source,
   * #80), so it must be a faithful, shorter rendering of the input — never an
   * invention. Returns the summary string; the caller persists it, re-embeds
   * off it, bumps `version` and appends to `provenance.history`.
   */
  summarize(text: string): Promise<string>;

  /**
   * Encoder extraction stage (#98): pull structured `entities[]` and `tags[]`
   * out of `text` on the cheap (fast) model class. Each entity is a typed graph
   * node candidate `{ key, text, role, resolved }` for the associative-graph
   * doorway (#79); `tags[]` are lowercased salient keywords. `resolved` marks
   * an entity whose `key` maps to a KNOWN canonical entity — with no canonical
   * store yet (#79), the encoder currently leaves it `false` for all entities.
   * Must never invent: only entities/tags grounded in `text`.
   */
  extract(text: string): Promise<{ entities: Entity[]; tags: string[] }>;

  /**
   * J5 belief-migration stance classifier (#201, §08.7): given an EXISTING stored
   * belief and an INCOMING one on the same subject, classify how the incoming
   * belief relates to the existing — on the cheap (fast) model class:
   *  - `agree`      — the incoming restates/reinforces the existing belief;
   *  - `refine`     — the incoming elaborates/narrows it (same stance, more detail);
   *  - `contradict` — the incoming asserts the opposite ("love the gym" → "dread it").
   * The caller (never the model) decides what to DO with the stance — the hard
   * rule "never silently overwrite a belief" lives in {@link decideMigration}, not
   * here. Fake-by-default so CI is deterministic. Must classify only from the two
   * texts; never invent a third position.
   */
  classifyStance(existing: string, incoming: string): Promise<BeliefStance>;

  /**
   * Encoder type-classifier stage (#96, §11.7): classify `text` into EXACTLY ONE
   * of the 5 modeled {@link MemoryType}s on the cheap (fast) model class, and
   * return the chosen type plus a per-type confidence map. This REPLACES the
   * capture-time hardcoded `episodic` — `type` drives §06 half-life and §05
   * ranking, so every downstream stage depends on it. The deterministic future-
   * time rule (`maybeArmReminder`) remains a high-precision `prospective`
   * override applied AFTER this stage; the model fills the rest. Fake-by-default
   * so CI is deterministic and offline. Must classify only from `text`; never
   * invent a sixth type (a malformed reply degrades to `episodic`).
   */
  classifyType(text: string): Promise<TypeClassification>;

  /**
   * Encoder per-type attribute extraction (#100, §11.7): AFTER the type is
   * decided (#96), fill the matching `typeAttrs` sub-schema for `text` on the
   * cheap (fast) model class — episodic `participants`/`location`/`eventTime`,
   * semantic `subject`/`predicate`, emotional `valence`/`arousal`, procedural
   * ordered `steps`. Returns a payload that ALWAYS validates against
   * `memoryTypeAttrsFor(type)` (an empty `{}` when nothing is groundable —
   * defaults fill over time); the caller re-validates before persist as a
   * belt-and-braces guard. `prospective` is NOT a valid argument here: its
   * `typeAttrs` are owned by the deterministic reminder-arm override
   * (`maybeArmReminder`), never the model. Fake-by-default so CI is deterministic
   * and offline. Must extract only from `text`; never invent a field.
   */
  extractTypeAttrs(
    type: Exclude<MemoryType, 'prospective'>,
    text: string,
  ): Promise<MemoryTypeAttrs>;

  /**
   * Encoder multi-object split stage (#102, §04.5): break `text` into the ORDERED
   * list of distinct memory objects it contains, on the cheap (fast) model class.
   * A note that bundles an event + a fact + an intention returns three strings;
   * a single-memory note returns one (the N=1 case that preserves the existing
   * single-object pipeline). Each returned string is a self-contained memory in
   * the note's own words — never invented, never two distinct memories merged.
   * ALWAYS returns at least one object for non-empty input (a malformed reply
   * degrades to `[text]`), so the encoder always has something to encode.
   * Fake-by-default so CI is deterministic and offline.
   */
  segment(text: string): Promise<string[]>;
}

/** How an incoming belief relates to a stored one on the same subject (§08.7). */
export type BeliefStance = 'agree' | 'refine' | 'contradict';

/**
 * The §04.5 multi-object split system prompt (#102), shared by the real
 * providers. A single human sentence often bundles several distinct things to
 * remember ("Met Sarah at the meetup, she's starting a company, remind me to
 * email her Friday" = an episodic + a semantic fact + a prospective reminder).
 * The encoder is a SPLITTER, not a labeller: this asks the model to break the
 * note into the independent memory objects it actually contains, each a faithful
 * span/paraphrase of the note — never invented, never merged into one when the
 * note holds several. A note with exactly one memory returns a single-element
 * list (the N=1 case), so the single-object path is preserved.
 */
export const SEGMENT_SYSTEM_PROMPT =
  'You are a memory encoder that SPLITS a personal note into the distinct things ' +
  'it asks to remember. A single sentence often bundles several: an event that ' +
  'happened, a durable fact, an intention with a deadline, a feeling. Break the ' +
  'note into those independent pieces — one per distinct memory. Use ONLY the ' +
  "note's own content; never invent, never merge two distinct memories into one, " +
  'and if the note is a single memory return exactly one piece. Respond with ' +
  'STRICT JSON only, no prose outside it, of the form {"objects": string[]}, where ' +
  'each string is one self-contained memory in the note\'s own words. Preserve the ' +
  'order the pieces appear in the note.';

/**
 * Defensively parse a real model's split reply into an ORDERED list of object
 * texts (#102) — a pure, network-free function so the "never invent / never
 * crash / always at least one object" contract lives in ONE unit-testable place,
 * shared by the Claude + OpenAI providers. Tolerates surrounding prose/fences by
 * extracting the first JSON object. Each `objects[]` entry is kept only if it is
 * a non-empty trimmed string; order is preserved and exact duplicates are dropped.
 * A parse failure, a non-object, or an empty/absent list degrades to a
 * SINGLE-element list of the original `fallbackText` — the split can never lose
 * the capture or emit zero objects (the encoder always has something to encode).
 */
export function parseSegmentResponse(text: string, fallbackText: string): string[] {
  const one = (): string[] => {
    const t = fallbackText.trim();
    return t ? [t] : [];
  };

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return one();

  let obj: { objects?: unknown };
  try {
    obj = JSON.parse(text.slice(start, end + 1)) as { objects?: unknown };
  } catch {
    return one();
  }

  if (!Array.isArray(obj.objects)) return one();
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of obj.objects) {
    if (typeof raw !== 'string') continue;
    const piece = raw.trim();
    if (!piece || seen.has(piece)) continue;
    seen.add(piece);
    out.push(piece);
  }
  return out.length > 0 ? out : one();
}
