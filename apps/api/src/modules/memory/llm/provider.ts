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
import type { ConversationTurn, Entity, EntityRole } from '@thebrain/types';
import { ENTITY_ROLES } from '@thebrain/types';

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
}
