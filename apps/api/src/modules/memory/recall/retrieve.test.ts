import type { Memory } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import { type RetrievalDeps, type ScoredMemory, retrieveCandidates } from './retrieve.js';

/**
 * Hermetic tests for the §05 retrieval front-end (recall state-machine wiring):
 * plan → budgeted fan-out → RRF fusion → rerank, over INJECTED doorways (no
 * DB/model). The planner, runPlan, fusion and rerank each have their own suites;
 * this proves the composition + the vector-cosine confidence signals + degrade.
 */

function mem(id: string, over: Partial<Memory> = {}): Memory {
  return { id, heat: 0.5, isPrivate: false, summary: `summary ${id}`, text: `text ${id}`, ...over } as Memory;
}
function sm(id: string, score: number, over: Partial<Memory> = {}): ScoredMemory {
  return { memory: mem(id, over), score };
}

// A LOOKUP query plans BOTH keyword + vector (planner PLAN_TEMPLATES.LOOKUP).
const LOOKUP_QUERY = 'what is the wifi password';
// A bare associative query falls through to OPEN — whose plan requests `graph`.
const OPEN_QUERY = 'priya and the cafe';

function deps(over: Partial<RetrievalDeps> = {}): RetrievalDeps & {
  vector: ReturnType<typeof vi.fn>;
  keyword: ReturnType<typeof vi.fn>;
  graph: ReturnType<typeof vi.fn>;
  deriveSeedEntities: ReturnType<typeof vi.fn>;
  temporal: ReturnType<typeof vi.fn>;
  parseDateRange: ReturnType<typeof vi.fn>;
  rerank: ReturnType<typeof vi.fn>;
} {
  return {
    vector: vi.fn(async () => [sm('A', 0.9), sm('B', 0.7)]),
    keyword: vi.fn(async () => [sm('B', 5), sm('C', 3)]),
    graph: vi.fn(async () => [sm('G', 0.5)]),
    deriveSeedEntities: vi.fn(async () => [] as string[]),
    // By default no date range parses ⇒ the temporal doorway stays unwired.
    temporal: vi.fn(async () => [sm('T', 3)]),
    parseDateRange: vi.fn(() => null),
    rerank: vi.fn(async () => new Map<string, number>()),
    ...over,
  } as never;
}

// A TEMPORAL query (planner classifies "last week" → TEMPORAL, which requests the
// temporal doorway). A frozen `now` keeps this reproducible (M10 / invariant §2.6).
const TEMPORAL_QUERY = 'what did i do last week';
const FROZEN_NOW = new Date('2026-07-07T12:00:00.000Z');
const FAKE_RANGE = { from: new Date('2026-06-29T00:00:00.000Z'), to: new Date('2026-07-05T23:59:59.999Z') };

describe('retrieveCandidates', () => {
  it('fans out both planned doorways, fuses + reranks, and hydrates the union', async () => {
    const d = deps();
    const result = await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10 });

    expect(d.vector).toHaveBeenCalledTimes(1);
    expect(d.keyword).toHaveBeenCalledTimes(1);
    expect(new Set(result.doorwaysUsed)).toEqual(new Set(['vector', 'keyword']));
    // Every id surfaced by either doorway is hydrated and present.
    expect(new Set(result.hits.map((h) => h.memory.id))).toEqual(new Set(['A', 'B', 'C']));
  });

  it('derives the confidence signals from the VECTOR cosine scores only', async () => {
    const result = await retrieveCandidates(deps(), { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10 });
    expect(result.topCosine).toBe(0.9); // vector's best
    expect(result.secondCosine).toBe(0.7); // vector's second — keyword's 5/3 never leak in
  });

  it('passes the reranker the shortlist docs with privacy flags', async () => {
    const d = deps({ vector: vi.fn(async () => [sm('A', 0.9, { isPrivate: true })]) as never });
    await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10 });
    const docs = d.rerank.mock.calls[0]![1] as { objectId: string; isPrivate: boolean }[];
    expect(docs.find((x) => x.objectId === 'A')?.isPrivate).toBe(true);
  });

  it('lets the cross-encoder score reorder the shortlist (ce boosts C above A/B)', async () => {
    const d = deps({ rerank: vi.fn(async () => new Map([['C', 1]])) as never });
    const result = await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10 });
    // C, found only by keyword (low rrf), jumps to the top on a strong ce signal.
    expect(result.hits[0]!.memory.id).toBe('C');
  });

  it('degrades to keyword-only when there is no query embedding (vector skipped)', async () => {
    const d = deps();
    const result = await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: null, limit: 10 });
    expect(d.vector).not.toHaveBeenCalled();
    expect(d.keyword).toHaveBeenCalledTimes(1);
    expect(result.doorwaysUsed).toEqual(['keyword']);
    expect(result.topCosine).toBe(0); // no vector doorway → no cosine coverage signal
  });

  // #206 AC1: a cache hit (cached working set supplied) skips the keyword doorway
  // — fewer retriever calls on a follow-up — while the vector doorway still runs
  // (fresh confidence signal). AC2: a miss (no cached) runs the full fan-out.
  it('skips the keyword doorway on a cache hit, and folds the cached set into fusion', async () => {
    const cached: ScoredMemory[] = [sm('CACHED', 0.42)];
    const d = deps();
    const result = await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10, cached });

    expect(d.vector).toHaveBeenCalledTimes(1); // still runs → fresh cosine
    expect(d.keyword).not.toHaveBeenCalled(); // skipped on a hit (fewer calls)
    expect(result.doorwaysUsed).toEqual(['vector']);
    // The cached candidate is present in the fused output.
    expect(result.hits.some((h) => h.memory.id === 'CACHED')).toBe(true);
    // A miss (no cached) DOES call keyword — the full fan-out fallback.
    const d2 = deps();
    await retrieveCandidates(d2, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10 });
    expect(d2.keyword).toHaveBeenCalledTimes(1);
  });

  it('returns a workingSet (the fused shortlist) for the caller to cache', async () => {
    const result = await retrieveCandidates(deps(), { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 1 });
    // hits is capped at limit (1) but the workingSet retains the full fused shortlist.
    expect(result.hits).toHaveLength(1);
    expect(result.workingSet.length).toBeGreaterThan(1);
  });

  // #248: the graph doorway is wired only when the plan requests it AND the query
  // names ≥1 known entity; its hits are fused in with the rest.
  it('wires the graph doorway when an OPEN query yields seed entities, and contributes its hits', async () => {
    const d = deps({ deriveSeedEntities: vi.fn(async () => ['priya']) as never });
    const result = await retrieveCandidates(d, { query: OPEN_QUERY, queryVec: [1, 0, 0], limit: 10 });

    expect(d.deriveSeedEntities).toHaveBeenCalledWith(OPEN_QUERY);
    expect(d.graph).toHaveBeenCalledTimes(1);
    expect(result.doorwaysUsed).toContain('graph');
    expect(result.hits.some((h) => h.memory.id === 'G')).toBe(true); // graph-only hit surfaced
  });

  it('skips the graph doorway cleanly when the query names no known entity (no seeds)', async () => {
    const d = deps({ deriveSeedEntities: vi.fn(async () => [] as string[]) as never });
    const result = await retrieveCandidates(d, { query: OPEN_QUERY, queryVec: [1, 0, 0], limit: 10 });

    expect(d.deriveSeedEntities).toHaveBeenCalledTimes(1);
    expect(d.graph).not.toHaveBeenCalled();
    expect(result.doorwaysUsed).not.toContain('graph');
  });

  it('does not wire the graph doorway for a LOOKUP query (plan does not request it)', async () => {
    const d = deps({ deriveSeedEntities: vi.fn(async () => ['priya']) as never });
    await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10 });
    // LOOKUP plan has no graph doorway → we never even derive seeds for it.
    expect(d.deriveSeedEntities).not.toHaveBeenCalled();
    expect(d.graph).not.toHaveBeenCalled();
  });

  // #249: the temporal doorway is wired only when the plan requests it (TEMPORAL /
  // SUMMARIZE) AND the query carries a parseable date range; its hits fuse in.
  it('wires the temporal doorway when a TEMPORAL query parses a date range, and contributes its hits', async () => {
    const d = deps({ parseDateRange: vi.fn(() => FAKE_RANGE) as never });
    const result = await retrieveCandidates(d, {
      query: TEMPORAL_QUERY,
      queryVec: [1, 0, 0],
      limit: 10,
      now: FROZEN_NOW,
    });

    expect(d.parseDateRange).toHaveBeenCalledWith(TEMPORAL_QUERY, FROZEN_NOW);
    expect(d.temporal).toHaveBeenCalledTimes(1);
    // Called with the parsed range and the planned temporal `k` (12 for TEMPORAL).
    expect(d.temporal).toHaveBeenCalledWith(FAKE_RANGE, 12);
    expect(result.doorwaysUsed).toContain('temporal');
    expect(result.hits.some((h) => h.memory.id === 'T')).toBe(true); // temporal-only hit surfaced
  });

  it('skips the temporal doorway cleanly when the query carries no parseable range', async () => {
    const d = deps({ parseDateRange: vi.fn(() => null) as never });
    const result = await retrieveCandidates(d, {
      query: TEMPORAL_QUERY,
      queryVec: [1, 0, 0],
      limit: 10,
      now: FROZEN_NOW,
    });

    expect(d.parseDateRange).toHaveBeenCalledTimes(1);
    expect(d.temporal).not.toHaveBeenCalled();
    expect(result.doorwaysUsed).not.toContain('temporal');
  });

  it('does not wire the temporal doorway for a LOOKUP query (plan does not request it)', async () => {
    const d = deps({ parseDateRange: vi.fn(() => FAKE_RANGE) as never });
    await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 10, now: FROZEN_NOW });
    // LOOKUP plan has no temporal doorway → we never even parse a range for it.
    expect(d.parseDateRange).not.toHaveBeenCalled();
    expect(d.temporal).not.toHaveBeenCalled();
  });

  it('skips the temporal doorway on a cache hit (like keyword/graph)', async () => {
    const d = deps({ parseDateRange: vi.fn(() => FAKE_RANGE) as never });
    await retrieveCandidates(d, {
      query: TEMPORAL_QUERY,
      queryVec: [1, 0, 0],
      limit: 10,
      now: FROZEN_NOW,
      cached: [sm('CACHED', 0.42)],
    });
    expect(d.parseDateRange).not.toHaveBeenCalled();
    expect(d.temporal).not.toHaveBeenCalled();
  });

  it('caps the result at `limit`', async () => {
    const many = Array.from({ length: 12 }, (_, i) => sm(`m${i}`, 1 - i * 0.05));
    const d = deps({ vector: vi.fn(async () => many) as never, keyword: vi.fn(async () => []) as never });
    const result = await retrieveCandidates(d, { query: LOOKUP_QUERY, queryVec: [1, 0, 0], limit: 5 });
    expect(result.hits).toHaveLength(5);
  });
});
