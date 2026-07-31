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

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

/**
 * Grounding system prompt shared with the Claude provider: answer ONLY from the
 * supplied memories, say you don't know if they don't contain the answer, and
 * return strict JSON `{answer, usedIds}` so we recover exactly which contexts
 * were used. usedIds is intersected with the provided ids by the parser so a
 * hallucinated id can never become a citation (§ 13.5).
 */
const SYSTEM_PROMPT =
  'You are a personal-memory recall assistant. Answer the user question using ONLY ' +
  'the provided memories. Each memory is tagged with an id. If the memories do not ' +
  'contain the answer, say you do not know — never invent facts. Cite the ids of the ' +
  'memories you actually used. Respond with STRICT JSON only, no prose outside it, of ' +
  'the form {"answer": string, "usedIds": string[]}. usedIds MUST be a subset of the ' +
  'provided memory ids.';

/**
 * Parse a model's text response into `{answer, usedIds}` and intersect usedIds
 * with the provided context ids — a pure, network-free function so the citation
 * invariant (§ 13.5) is unit-testable. A hallucinated id can never survive the
 * intersection. When the JSON can't be parsed, fall back to the raw text as the
 * answer and treat every provided id as cited (the answer was grounded in them
 * by construction).
 */
export function parseRecallResponse(
  text: string,
  query: string,
  providedIds: string[],
): { answer: string; usedIds: string[] } {
  const provided = new Set(providedIds);
  const parsed = tryParse(text);
  if (parsed) {
    const usedIds = parsed.usedIds.filter((id) => provided.has(id));
    return { answer: parsed.answer, usedIds };
  }
  return {
    answer: text.trim() || `I don't have a memory about "${query}".`,
    usedIds: [...provided],
  };
}

function tryParse(text: string): { answer: string; usedIds: string[] } | null {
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

/**
 * Real Recall answerer backed by the OpenAI Chat Completions API (#48). Uses a
 * fast SLM (gpt-4o-mini by default) via global `fetch` — no SDK dependency. Key
 * from `env.OPENAI_API_KEY`. Selected by the factory when LLM_PROVIDER=openai or
 * inferred from the key; absent → fake fallback.
 *
 * The system prompt forces grounding (identical to the Claude provider) and we
 * request JSON output via `response_format`. usedIds is intersected with the
 * provided ids so a hallucinated id can never become a citation (§ 13.5).
 */
export class OpenAiLlmProvider implements LlmProvider {
  /**
   * Sends text off-box by default, so private memories are excluded (#112).
   * An OpenAI-compatible LOCAL server (Ollama on loopback) passes
   * `isThirdParty=false` explicitly via the constructor — the only way it can be
   * false, so a remote base URL can never silently disarm the §2.2 fence.
   */
  readonly isThirdParty: boolean;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly chatUrl: string;

  constructor(
    apiKey: string,
    model = 'gpt-4o-mini',
    opts: { baseUrl?: string; isThirdParty?: boolean } = {},
  ) {
    this.apiKey = apiKey;
    this.model = model;
    this.chatUrl = opts.baseUrl
      ? `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`
      : OPENAI_URL;
    this.isThirdParty = opts.isThirdParty ?? true;
  }

  async answer(
    query: string,
    contexts: { id: string; text: string }[],
    history?: ConversationTurn[],
  ): Promise<{ answer: string; usedIds: string[] }> {
    if (contexts.length === 0) {
      return { answer: `I don't have a memory about "${query}".`, usedIds: [] };
    }

    const memoryBlock = contexts.map((c) => `[id: ${c.id}]\n${c.text}`).join('\n\n');
    // Prepend prior turns as context only (#55) — citations still come ONLY
    // from the memory ids below.
    const userContent = `${formatHistoryBlock(history)}Memories:\n\n${memoryBlock}\n\nQuestion: ${query}`;

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI recall failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const text = (json.choices?.[0]?.message?.content ?? '').trim();

    return parseRecallResponse(
      text,
      query,
      contexts.map((c) => c.id),
    );
  }

  /**
   * Grounded reconstruction (§05.5, #143). Synthesizes the answer from the
   * numbered top-k evidence with a mode-aware grounding prompt, emitting inline
   * `[id]` citations. The reply is free prose (no `response_format` JSON): we
   * recover `citedIds` by scanning its `[id]` tokens and intersecting with the
   * provided evidence, so a hallucinated id can never become a citation (§13.5).
   * Callers skip this on an empty corpus; an empty list returns an uncited
   * empty-state without a network call.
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

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: reconstructSystemPrompt(mode) },
          { role: 'user', content: userContent },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI reconstruct failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const answer = (json.choices?.[0]?.message?.content ?? '').trim();

    return { answer, citedIds: extractCitedIds(answer, evidence.map((e) => e.id)) };
  }

  /**
   * Encoder summarize stage (#97). Distils `text` into a concise structured
   * summary via the chat model. The prompt forbids invention — the summary is
   * re-embedded and used as the FTS/recall source, so it must be a faithful,
   * shorter rendering. Returns the trimmed model text; falls back to the input
   * on an empty response.
   */
  async summarize(text: string): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed) return '';

    const system =
      'You are a memory encoder. Distil the user note into a single concise summary ' +
      'sentence that captures its essential meaning. Use ONLY information present in the ' +
      'note — never add facts. Output the summary text only, with no preamble or quotes.';

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: trimmed },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI summarize failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const summary = (json.choices?.[0]?.message?.content ?? '').trim();
    return summary || trimmed;
  }

  /**
   * J5 stance classification (#201, §08.7) via the chat model. Forces the closed
   * label set via {@link STANCE_SYSTEM_PROMPT} and defensively parses the reply —
   * a malformed answer degrades to `agree` (the safe non-destructive default).
   */
  async classifyStance(existing: string, incoming: string): Promise<BeliefStance> {
    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: STANCE_SYSTEM_PROMPT },
          { role: 'user', content: `EXISTING: ${existing}\nINCOMING: ${incoming}` },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI classifyStance failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return parseStanceResponse(json.choices?.[0]?.message?.content ?? '');
  }

  /**
   * Encoder type classification (#96, §11.7) via the chat model with
   * `response_format: json_object`. Forces the closed 5-type set + JSON shape via
   * {@link CLASSIFY_SYSTEM_PROMPT}; {@link parseClassifyResponse} defensively
   * parses the reply so a malformed answer degrades to `episodic` (the safe
   * neutral default) rather than throwing. Returns `episodic` with a zeroed
   * confidence map on empty input (no network call).
   */
  async classifyType(text: string): Promise<TypeClassification> {
    const trimmed = text.trim();
    if (!trimmed) return parseClassifyResponse('');

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: CLASSIFY_SYSTEM_PROMPT },
          { role: 'user', content: trimmed },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI classifyType failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return parseClassifyResponse(json.choices?.[0]?.message?.content ?? '');
  }

  /**
   * Encoder extraction stage (#98). Pulls structured `entities[]` + `tags[]`
   * from `text` via the chat model with `response_format: json_object`. The
   * prompt forbids invention and fixes the role set + JSON shape;
   * {@link parseExtractResponse} defensively parses the reply (dropping
   * untyped/unknown-role entities) so a malformed response degrades to empty
   * arrays rather than throwing. Returns empty on empty input.
   */
  async extract(text: string): Promise<{ entities: Entity[]; tags: string[] }> {
    const trimmed = text.trim();
    if (!trimmed) return { entities: [], tags: [] };

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
          { role: 'user', content: trimmed },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI extract failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const out = (json.choices?.[0]?.message?.content ?? '').trim();
    return parseExtractResponse(out);
  }

  /**
   * Encoder per-type attribute extraction (#100, §11.7) via the chat model with
   * `response_format: json_object`. AFTER the type is decided (#96), fills the
   * matching `typeAttrs` sub-schema with the per-type system prompt;
   * {@link parseTypeAttrsResponse} defensively parses AND schema-validates the
   * reply, so a malformed/out-of-range answer degrades to `{}` rather than
   * throwing. Returns `{}` on empty input (no network call). `prospective` is not
   * a valid argument (its attrs are the reminder-arm override's), so the type
   * excludes it.
   */
  async extractTypeAttrs(
    type: Exclude<MemoryType, 'prospective'>,
    text: string,
  ): Promise<MemoryTypeAttrs> {
    const trimmed = text.trim();
    if (!trimmed) return {};

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: TYPE_ATTRS_SYSTEM_PROMPT[type] },
          { role: 'user', content: trimmed },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI extractTypeAttrs failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const out = (json.choices?.[0]?.message?.content ?? '').trim();
    return parseTypeAttrsResponse(type, out);
  }

  /**
   * Encoder multi-object split (#102, §04.5) via the chat model with
   * `response_format: json_object`. Splits the note into its distinct memory
   * objects via {@link SEGMENT_SYSTEM_PROMPT}; {@link parseSegmentResponse}
   * defensively parses the reply and guarantees at least one object (a
   * malformed/empty reply degrades to `[text]`), so the encoder never loses the
   * capture. Returns `[]` on empty input (no network call).
   */
  async segment(text: string): Promise<string[]> {
    const trimmed = text.trim();
    if (!trimmed) return [];

    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SEGMENT_SYSTEM_PROMPT },
          { role: 'user', content: trimmed },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI segment failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const out = (json.choices?.[0]?.message?.content ?? '').trim();
    return parseSegmentResponse(out, trimmed);
  }
}
