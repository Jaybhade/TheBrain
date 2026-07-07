import { describe, expect, it } from 'vitest';
import type { Entity, MemoryType, MemoryTypeAttrs } from '@thebrain/types';
import type { EmbeddingProvider } from './embedding/provider.js';
import type { LlmProvider, TypeClassification } from './llm/provider.js';
import {
  classifyForEncode,
  embedForEncode,
  extractForEncode,
  extractTypeAttrsForEncode,
  segmentForEncode,
  summarizeForEncode,
} from './encode-queue.js';

/**
 * Privacy fence for third-party encode work (#112, §11/§12, ADR-0003).
 *
 * The invariant: a private memory's text MUST NEVER be sent to a third-party
 * API. The encoder (#97) has TWO off-box steps — summarize (LLM) and embed
 * (embedding API) — and each goes through a single choke point
 * (`summarizeForEncode` / `embedForEncode`). These tests fail the moment a
 * third-party provider could receive a private memory's text, which is exactly
 * the regression #76/#112 asks for. Pure: no DB, no network — spy providers
 * record every text they are asked to process.
 */

/** An embedding provider that records every batch it is asked to embed. */
function spyEmbedder(isThirdParty: boolean): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    dimensions: 8,
    isThirdParty,
    async embed(texts: string[]): Promise<number[][]> {
      calls.push(texts);
      return texts.map(() => new Array(8).fill(0.125));
    },
    calls,
  };
}

/** An LLM provider that records every text it is asked to summarize / extract / classify. */
function spyLlm(isThirdParty: boolean): LlmProvider & {
  summarizeCalls: string[];
  extractCalls: string[];
  classifyCalls: string[];
  typeAttrsCalls: string[];
  segmentCalls: string[];
} {
  const summarizeCalls: string[] = [];
  const extractCalls: string[] = [];
  const classifyCalls: string[] = [];
  const typeAttrsCalls: string[] = [];
  const segmentCalls: string[] = [];
  return {
    isThirdParty,
    async segment(text: string): Promise<string[]> {
      segmentCalls.push(text);
      return [text, `${text} (second)`];
    },
    async answer(): Promise<{ answer: string; usedIds: string[] }> {
      return { answer: '', usedIds: [] };
    },
    async reconstruct(): Promise<{ answer: string; citedIds: string[] }> {
      return { answer: '', citedIds: [] };
    },
    async summarize(text: string): Promise<string> {
      summarizeCalls.push(text);
      return `summary: ${text}`;
    },
    async extract(text: string): Promise<{ entities: Entity[]; tags: string[] }> {
      extractCalls.push(text);
      return { entities: [], tags: [`tag:${text}`] };
    },
    async classifyStance(): Promise<'agree' | 'refine' | 'contradict'> {
      return 'agree';
    },
    async classifyType(text: string): Promise<TypeClassification> {
      classifyCalls.push(text);
      return {
        type: 'semantic',
        confidence: { episodic: 0, semantic: 1, prospective: 0, emotional: 0, procedural: 0 },
      };
    },
    async extractTypeAttrs(
      _type: Exclude<MemoryType, 'prospective'>,
      text: string,
    ): Promise<MemoryTypeAttrs> {
      typeAttrsCalls.push(text);
      return { subject: text };
    },
    summarizeCalls,
    extractCalls,
    classifyCalls,
    typeAttrsCalls,
    segmentCalls,
  };
}

describe('embedForEncode — embedding privacy fence (#112)', () => {
  it('NEVER sends a private memory to a third-party embedder (and skips persisting)', async () => {
    const provider = spyEmbedder(true); // e.g. Voyage / OpenAI
    const vector = await embedForEncode(provider, { isPrivate: true, text: 'my secret thought' });

    // The whole point: the third-party API saw nothing, and there is no vector
    // to persist (the row stays recallable via the keyword/FTS doorway instead).
    expect(provider.calls).toEqual([]);
    expect(vector).toBeNull();
  });

  it('embeds a PUBLIC memory with a third-party provider as normal', async () => {
    const provider = spyEmbedder(true);
    const vector = await embedForEncode(provider, { isPrivate: false, text: 'shareable note' });

    expect(provider.calls).toEqual([['shareable note']]);
    expect(vector).toHaveLength(8);
  });

  it('a LOCAL provider (the fake) may embed a private memory — it never leaves the box', async () => {
    const provider = spyEmbedder(false); // in-process fake
    const vector = await embedForEncode(provider, { isPrivate: true, text: 'private but local' });

    expect(provider.calls).toEqual([['private but local']]);
    expect(vector).toHaveLength(8);
  });
});

describe('summarizeForEncode — LLM privacy fence (#97 × #112)', () => {
  it('NEVER sends a private memory to a third-party LLM (raw text is its own summary)', async () => {
    const provider = spyLlm(true); // e.g. Claude / OpenAI
    const summary = await summarizeForEncode(provider, { isPrivate: true, text: 'my secret thought' });

    // The third-party LLM saw nothing; the raw text stands in as the summary so
    // the row stays recallable in-box via the keyword/FTS doorway.
    expect(provider.summarizeCalls).toEqual([]);
    expect(summary).toBe('my secret thought');
  });

  it('summarizes a PUBLIC memory with a third-party LLM as normal', async () => {
    const provider = spyLlm(true);
    const summary = await summarizeForEncode(provider, { isPrivate: false, text: 'shareable note' });

    expect(provider.summarizeCalls).toEqual(['shareable note']);
    expect(summary).toBe('summary: shareable note');
  });

  it('a LOCAL LLM (the fake) may summarize a private memory — it never leaves the box', async () => {
    const provider = spyLlm(false); // in-process fake
    const summary = await summarizeForEncode(provider, { isPrivate: true, text: 'private but local' });

    expect(provider.summarizeCalls).toEqual(['private but local']);
    expect(summary).toBe('summary: private but local');
  });
});

describe('extractForEncode — entity/tag privacy fence (#98 × #112)', () => {
  it('NEVER sends a private memory to a third-party extractor (yields no entities/tags)', async () => {
    const provider = spyLlm(true); // e.g. Claude / OpenAI
    const result = await extractForEncode(provider, { isPrivate: true, text: 'my secret thought' });

    // The third-party LLM saw nothing; the row carries no graph entities/tags
    // but stays recallable in-box via the keyword/FTS doorway on its text.
    expect(provider.extractCalls).toEqual([]);
    expect(result).toEqual({ entities: [], tags: [] });
  });

  it('extracts from a PUBLIC memory with a third-party extractor as normal', async () => {
    const provider = spyLlm(true);
    const result = await extractForEncode(provider, { isPrivate: false, text: 'shareable note' });

    expect(provider.extractCalls).toEqual(['shareable note']);
    expect(result.tags).toEqual(['tag:shareable note']);
  });

  it('a LOCAL extractor (the fake) may extract from a private memory — it never leaves the box', async () => {
    const provider = spyLlm(false); // in-process fake
    const result = await extractForEncode(provider, { isPrivate: true, text: 'private but local' });

    expect(provider.extractCalls).toEqual(['private but local']);
    expect(result.tags).toEqual(['tag:private but local']);
  });
});

describe('classifyForEncode — type-classifier privacy fence (#96 × #112)', () => {
  it('NEVER sends a private memory to a third-party classifier (leaves type untouched)', async () => {
    const provider = spyLlm(true); // e.g. Claude / OpenAI
    const type = await classifyForEncode(provider, { isPrivate: true, text: 'my secret thought' });

    // The third-party LLM saw nothing; null tells the caller to keep the current
    // type (the conservative capture-time default) — the row never leaves the box.
    expect(provider.classifyCalls).toEqual([]);
    expect(type).toBeNull();
  });

  it('classifies a PUBLIC memory with a third-party classifier as normal', async () => {
    const provider = spyLlm(true);
    const type = await classifyForEncode(provider, { isPrivate: false, text: 'shareable note' });

    expect(provider.classifyCalls).toEqual(['shareable note']);
    expect(type).toBe('semantic');
  });

  it('a LOCAL classifier (the fake) may classify a private memory — it never leaves the box', async () => {
    const provider = spyLlm(false); // in-process fake
    const type = await classifyForEncode(provider, { isPrivate: true, text: 'private but local' });

    expect(provider.classifyCalls).toEqual(['private but local']);
    expect(type).toBe('semantic');
  });
});

describe('extractTypeAttrsForEncode — per-type attribute privacy fence (#100 × #112)', () => {
  it('NEVER sends a private memory to a third-party attribute extractor (yields {})', async () => {
    const provider = spyLlm(true); // e.g. Claude / OpenAI
    const attrs = await extractTypeAttrsForEncode(provider, 'semantic', {
      isPrivate: true,
      text: 'my secret belief',
    });

    // The third-party LLM saw nothing; the row keeps an empty payload (defaults
    // fill over time) but stays recallable in-box via the keyword/FTS doorway.
    expect(provider.typeAttrsCalls).toEqual([]);
    expect(attrs).toEqual({});
  });

  it('extracts attrs from a PUBLIC memory with a third-party extractor as normal', async () => {
    const provider = spyLlm(true);
    const attrs = await extractTypeAttrsForEncode(provider, 'semantic', {
      isPrivate: false,
      text: 'shareable fact',
    });

    expect(provider.typeAttrsCalls).toEqual(['shareable fact']);
    expect(attrs).toEqual({ subject: 'shareable fact' });
  });

  it('a LOCAL extractor (the fake) may extract attrs from a private memory — it never leaves the box', async () => {
    const provider = spyLlm(false); // in-process fake
    const attrs = await extractTypeAttrsForEncode(provider, 'semantic', {
      isPrivate: true,
      text: 'private but local',
    });

    expect(provider.typeAttrsCalls).toEqual(['private but local']);
    expect(attrs).toEqual({ subject: 'private but local' });
  });
});

describe('segmentForEncode — multi-object split privacy fence (#102 × #112)', () => {
  it('NEVER sends a private memory to a third-party splitter (keeps it a single object)', async () => {
    const provider = spyLlm(true); // e.g. Claude / OpenAI
    const objects = await segmentForEncode(provider, {
      isPrivate: true,
      text: 'call the dentist and Priya is allergic',
    });

    // The third-party LLM saw nothing; the private capture stays a single object
    // (no fan-out) and never leaves the box — recall still works via FTS.
    expect(provider.segmentCalls).toEqual([]);
    expect(objects).toEqual(['call the dentist and Priya is allergic']);
  });

  it('splits a PUBLIC memory with a third-party splitter as normal', async () => {
    const provider = spyLlm(true);
    const objects = await segmentForEncode(provider, {
      isPrivate: false,
      text: 'shareable note',
    });

    expect(provider.segmentCalls).toEqual(['shareable note']);
    expect(objects).toEqual(['shareable note', 'shareable note (second)']);
  });

  it('a LOCAL splitter (the fake) may split a private memory — it never leaves the box', async () => {
    const provider = spyLlm(false); // in-process fake
    const objects = await segmentForEncode(provider, {
      isPrivate: true,
      text: 'private but local',
    });

    expect(provider.segmentCalls).toEqual(['private but local']);
    expect(objects).toEqual(['private but local', 'private but local (second)']);
  });
});
