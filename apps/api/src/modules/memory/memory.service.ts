import { randomUUID } from 'node:crypto';
import type {
  AskRequest,
  AskResponse,
  CaptureRequest,
  CaptureResponse,
  Memory,
} from '@thebrain/types';
import { computeHeat, tierForHeat } from '@thebrain/core';
import { memoryRepository } from './memory.repository.js';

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
    const salience = 0.6; // a real encoder infers this; fixed for the stub.
    const heat = computeHeat({ lastAccessedMsAgo: 0, frequency: 1, salience });

    const memory: Memory = {
      id: randomUUID(),
      userId,
      type: 'episodic',
      status: 'active',
      source: input.source,
      rawText: input.text,
      text: input.text,
      heat,
      tier: tierForHeat(heat),
      salience,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      expiresAt: null,
      version: 1,
      createdAt: input.capturedAt ?? now,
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
          tags: m.tags,
          createdAt: m.createdAt,
        },
        score: m.heat,
      })),
    };
  },
};
