import { randomUUID } from 'node:crypto';
import type {
  AskRequest,
  AskResponse,
  CaptureRequest,
  CaptureResponse,
  Memory,
  MemoryType,
  MemoryTypeAttrs,
} from '@thebrain/types';
import { computeHeat, tierForHeat } from '@thebrain/core';
import { memoryRepository } from './memory.repository.js';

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
 * The memory service threads the four verbs through one substrate. The encode
 * pipeline here is deliberately synchronous and shallow — in production the
 * controller would only ACK (capture) and hand off to Temporal/LangGraph for
 * classification, embedding and linking (deep-dive § 04).
 */
export const memoryService = {
  /** CAPTURE — accept a thought and file it by heat. */
  async capture(userId: string, input: CaptureRequest): Promise<CaptureResponse> {
    const now = new Date().toISOString();
    const capturedAt = input.capturedAt ?? now;
    const salience = 0.6; // a real encoder infers this; fixed for the stub.
    const confidence = 0.7; // trustworthiness; the encoder refines this later.
    const heat = computeHeat({ lastAccessedMsAgo: 0, frequency: 1, salience });
    const type: Memory['type'] = 'episodic'; // a real encoder classifies this.

    const memory: Memory = {
      id: randomUUID(),
      userId,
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
      // Provenance origin is set at capture; history accrues on each rewrite.
      provenance: {
        origin: { source: input.source, at: capturedAt },
        history: [],
      },
      // A default per-type payload so downstream stages have a stable shape.
      typeAttrs: defaultTypeAttrs(type),
      version: 1,
      createdAt: capturedAt,
      updatedAt: now,
      lastAccessedAt: null,
    };

    await memoryRepository.insert(memory);
    return { memoryId: memory.id, accepted: true };
  },

  /** REMEMBER — the user's working set, hottest first. */
  async list(userId: string, limit: number): Promise<Memory[]> {
    return memoryRepository.listByUser(userId, limit);
  },

  /** ASK — query the past with citations (retrieval stub). */
  async ask(userId: string, input: AskRequest): Promise<AskResponse> {
    const hits = await memoryRepository.search(userId, input.query, input.limit);
    return {
      answer: hits.length
        ? `Found ${hits.length} memory(ies) related to "${input.query}".`
        : `I don't have any memory about "${input.query}" yet.`,
      confidence: hits.length ? Math.min(0.5 + hits.length * 0.1, 0.95) : 0.1,
      citations: hits.map((m) => ({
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
        score: m.heat,
      })),
    };
  },
};
