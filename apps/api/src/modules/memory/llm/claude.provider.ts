import type { ConversationTurn, Entity, MemoryType, MemoryTypeAttrs } from '@thebrain/types';
import { formatHistoryBlock } from '../conversation.js';
import {
  CLASSIFY_SYSTEM_PROMPT,
  EXTRACT_SYSTEM_PROMPT,
  SEGMENT_SYSTEM_PROMPT,
  STANCE_SYSTEM_PROMPT,
  TYPE_ATTRS_SYSTEM_PROMPT,
  extractCitedIds,
  formatReconstructEvidence,
  parseClassifyResponse,
  parseExtractResponse,
  parseSegmentResponse,
  parseStanceResponse,
  parseTypeAttrsResponse,
  reconstructSystemPrompt,
  type BeliefStance,
  type LlmProvider,
  type ReconstructEvidence,
  type ReconstructMode,
  type ReconstructResult,
  type TypeClassification,
} from './provider.js';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

/**
 * Real Recall answerer backed by the Anthropic Messages API (#5). Uses a FAST
 * model (Claude Haiku) via global `fetch` — no SDK dependency. Key from
 * `env.ANTHROPIC_API_KEY`. Selected by the factory only when a key is present;
 * absent → fake fallback.
 *
 * The system prompt forces grounding: answer ONLY from the provided memories,
 * cite which memory ids were used, and say you don't know if they don't contain
 * the answer. The model is asked to return strict JSON `{answer, usedIds}` so we
 * can recover exactly which contexts it leaned on; `usedIds` is intersected with
 * the provided ids by the caller so a hallucinated id can never become a
 * citation (§ 13.5).
 */
export class ClaudeProvider implements LlmProvider {
  /** Sends text to Anthropic's API — off-box, so private memories are excluded (#112). */
  readonly isThirdParty = true;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model = 'claude-haiku-4-5') {
    this.apiKey = apiKey;
    this.model = model;
  }

  async answer(
    query: string,
    contexts: { id: string; text: string }[],
    history?: ConversationTurn[],
  ): Promise<{ answer: string; usedIds: string[] }> {
    if (contexts.length === 0) {
      return { answer: `I don't have a memory about "${query}".`, usedIds: [] };
    }

    const system =
      'You are a personal-memory recall assistant. Answer the user question using ONLY ' +
      'the provided memories. Each memory is tagged with an id. If the memories do not ' +
      'contain the answer, say you do not know — never invent facts. Cite the ids of the ' +
      'memories you actually used. Respond with STRICT JSON only, no prose outside it, of ' +
      'the form {"answer": string, "usedIds": string[]}. usedIds MUST be a subset of the ' +
      'provided memory ids.';

    const memoryBlock = contexts.map((c) => `[id: ${c.id}]\n${c.text}`).join('\n\n');
    // Prepend prior turns as context only (#55) — citations still come ONLY
    // from the memory ids below.
    const userContent = `${formatHistoryBlock(history)}Memories:\n\n${memoryBlock}\n\nQuestion: ${query}`;

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 1024,
        system,
        messages: [{ role: 'user', content: userContent }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic recall failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      content?: { type: string; text?: string }[];
    };
    const text = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    const providedIds = new Set(contexts.map((c) => c.id));
    const parsed = this.tryParse(text);
    if (parsed) {
      // Citations are never fakeable: keep only ids we actually retrieved.
      const usedIds = parsed.usedIds.filter((id) => providedIds.has(id));
      return { answer: parsed.answer, usedIds };
    }

    // Couldn't parse JSON — fall back to the raw text and treat all provided
    // contexts as cited (the answer was grounded in them by construction).
    return { answer: text || `I don't have a memory about "${query}".`, usedIds: [...providedIds] };
  }

  /**
   * Grounded reconstruction (§05.5, #143). Re-scores nothing — it synthesizes the
   * answer from the numbered top-k evidence with a mode-aware grounding prompt,
   * emitting inline `[id]` citations. The reply is free prose (not JSON): we
   * recover `citedIds` by scanning its `[id]` tokens and intersecting with the
   * provided evidence, so a hallucinated id can never become a citation (§13.5).
   * Callers skip this on an empty corpus; an empty list defensively returns an
   * uncited empty-state without a network call.
   */
  async reconstruct(
    query: string,
    evidence: ReconstructEvidence[],
    mode: ReconstructMode,
    history?: ConversationTurn[],
  ): Promise<ReconstructResult> {
    if (evidence.length === 0) return { answer: '', citedIds: [] };

    const userContent =
      `${formatHistoryBlock(history)}Evidence:\n\n${formatReconstructEvidence(evidence)}\n\nQuestion: ${query}`;

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 1024,
        system: reconstructSystemPrompt(mode),
        messages: [{ role: 'user', content: userContent }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic reconstruct failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { content?: { type: string; text?: string }[] };
    const answer = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    return { answer, citedIds: extractCitedIds(answer, evidence.map((e) => e.id)) };
  }

  /**
   * Encoder summarize stage (#97). Distils `text` into a concise structured
   * summary on the cheap Haiku model. The prompt forbids invention — the
   * summary is re-embedded and used as the FTS/recall source, so it must be a
   * faithful, shorter rendering. Returns the raw model text (whitespace
   * trimmed); falls back to the input on an empty response.
   */
  async summarize(text: string): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed) return '';

    const system =
      'You are a memory encoder. Distil the user note into a single concise summary ' +
      'sentence that captures its essential meaning. Use ONLY information present in the ' +
      'note — never add facts. Output the summary text only, with no preamble or quotes.';

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 256,
        system,
        messages: [{ role: 'user', content: trimmed }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic summarize failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      content?: { type: string; text?: string }[];
    };
    const summary = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    return summary || trimmed;
  }

  /**
   * J5 stance classification (#201, §08.7) on the cheap Haiku model. Sends the two
   * beliefs, forces the closed label set via {@link STANCE_SYSTEM_PROMPT}, and
   * defensively parses the reply — a malformed answer degrades to `agree` (the
   * safe non-destructive default) rather than throwing.
   */
  async classifyStance(existing: string, incoming: string): Promise<BeliefStance> {
    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 8,
        system: STANCE_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: `EXISTING: ${existing}\nINCOMING: ${incoming}` }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic classifyStance failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { content?: { type: string; text?: string }[] };
    const reply = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();
    return parseStanceResponse(reply);
  }

  /**
   * Encoder type classification (#96, §11.7) on the cheap Haiku model. Sends the
   * note, forces the closed 5-type set + JSON shape via {@link CLASSIFY_SYSTEM_PROMPT},
   * and defensively parses the reply — a malformed answer degrades to `episodic`
   * (the safe neutral default) rather than throwing. Returns `episodic` with a
   * zeroed confidence map on empty input (no network call).
   */
  async classifyType(text: string): Promise<TypeClassification> {
    const trimmed = text.trim();
    if (!trimmed) return parseClassifyResponse('');

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 128,
        system: CLASSIFY_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: trimmed }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic classifyType failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { content?: { type: string; text?: string }[] };
    const out = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    return parseClassifyResponse(out);
  }

  /**
   * Encoder extraction stage (#98). Pulls structured `entities[]` + `tags[]`
   * from `text` on the cheap Haiku model. The prompt forbids invention and fixes
   * the role set + JSON shape; {@link parseExtractResponse} defensively parses
   * the reply (dropping untyped/unknown-role entities) so a malformed response
   * degrades to empty arrays rather than throwing. Returns empty on empty input.
   */
  async extract(text: string): Promise<{ entities: Entity[]; tags: string[] }> {
    const trimmed = text.trim();
    if (!trimmed) return { entities: [], tags: [] };

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 512,
        system: EXTRACT_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: trimmed }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic extract failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      content?: { type: string; text?: string }[];
    };
    const out = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    return parseExtractResponse(out);
  }

  /**
   * Encoder per-type attribute extraction (#100, §11.7) on the cheap Haiku model.
   * AFTER the type is decided (#96), fills the matching `typeAttrs` sub-schema
   * with the per-type system prompt; {@link parseTypeAttrsResponse} defensively
   * parses AND schema-validates the reply, so a malformed/out-of-range answer
   * degrades to `{}` rather than throwing. Returns `{}` on empty input (no
   * network call). `prospective` is not a valid argument (its attrs are the
   * reminder-arm override's), so the type excludes it.
   */
  async extractTypeAttrs(
    type: Exclude<MemoryType, 'prospective'>,
    text: string,
  ): Promise<MemoryTypeAttrs> {
    const trimmed = text.trim();
    if (!trimmed) return {};

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 512,
        system: TYPE_ATTRS_SYSTEM_PROMPT[type],
        messages: [{ role: 'user', content: trimmed }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic extractTypeAttrs failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { content?: { type: string; text?: string }[] };
    const out = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    return parseTypeAttrsResponse(type, out);
  }

  /**
   * Encoder multi-object split (#102, §04.5) on the cheap Haiku model. Splits the
   * note into its distinct memory objects via {@link SEGMENT_SYSTEM_PROMPT};
   * {@link parseSegmentResponse} defensively parses the reply and guarantees at
   * least one object (a malformed/empty reply degrades to `[text]`), so the
   * encoder never loses the capture. Returns `[]` on empty input (no network call).
   */
  async segment(text: string): Promise<string[]> {
    const trimmed = text.trim();
    if (!trimmed) return [];

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 512,
        system: SEGMENT_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: trimmed }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic segment failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { content?: { type: string; text?: string }[] };
    const out = (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim();

    return parseSegmentResponse(out, trimmed);
  }

  private tryParse(text: string): { answer: string; usedIds: string[] } | null {
    // Tolerate a fenced code block or surrounding prose by extracting the JSON object.
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      const obj = JSON.parse(text.slice(start, end + 1)) as {
        answer?: unknown;
        usedIds?: unknown;
      };
      if (typeof obj.answer !== 'string') return null;
      const usedIds = Array.isArray(obj.usedIds)
        ? obj.usedIds.filter((x): x is string => typeof x === 'string')
        : [];
      return { answer: obj.answer, usedIds };
    } catch {
      return null;
    }
  }
}
