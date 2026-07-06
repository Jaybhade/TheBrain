import { describe, expect, it, vi } from 'vitest';
import type { Memory } from '@thebrain/types';
import {
  type RecallRewriteDeps,
  addsContext,
  applyRecallRewrite,
  rewarmedHeat,
} from './recall-rewrite.js';

/**
 * Hermetic tests for §05.8 "recall is a rewrite" (#147): a successful recall
 * re-warms every cited memory (bump access_count → recompute heat toward HOT) and
 * — when the recall situates the memory in NEW context — lightly refines the
 * summary (bump version, append provenance), re-entering the write path. All side
 * effects go through injected deps, so this runs with no DB/network.
 */

function memory(over: Partial<Memory> = {}): Memory {
  return {
    id: 'm-1',
    userId: 'u-1',
    type: 'semantic',
    text: 'Priya is allergic to peanuts.',
    summary: 'Priya has a peanut allergy.',
    tier: 'cool',
    heat: 0.3,
    salience: 0.6,
    confidence: 0.9,
    accessCount: 2,
    tags: [],
    entities: [],
    links: [],
    isPrivate: false,
    status: 'active',
    encodeState: 'encoded',
    version: 1,
    provenance: { origin: { source: 'text', at: '2026-01-01T00:00:00.000Z' }, history: [] },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as Memory;
}

describe('addsContext', () => {
  it('is true when the query introduces content words the summary lacks', () => {
    expect(addsContext('Priya has a peanut allergy.', 'what should I avoid at the birthday party')).toBe(true);
  });

  it('is false when the query adds no new content words', () => {
    expect(addsContext('Priya has a peanut allergy', 'priya peanut allergy')).toBe(false);
    expect(addsContext('Priya has a peanut allergy', 'the a is')).toBe(false); // only stopwords
  });
});

describe('rewarmedHeat', () => {
  it('recomputes heat as if just accessed (accessCount+1, zero age) → warmer', () => {
    const m = memory({ accessCount: 2, heat: 0.3 });
    const warmed = rewarmedHeat(m);
    // Freshly accessed (Δt=0) with one more access → hotter than the stale stored heat.
    expect(warmed).toBeGreaterThan(m.heat);
    expect(warmed).toBeGreaterThan(0);
    expect(warmed).toBeLessThanOrEqual(1);
  });
});

describe('applyRecallRewrite', () => {
  function spyDeps(over: Partial<RecallRewriteDeps> = {}): RecallRewriteDeps & {
    rewarm: ReturnType<typeof vi.fn>;
    refine: ReturnType<typeof vi.fn>;
    persistSummary: ReturnType<typeof vi.fn>;
    reEmbed: ReturnType<typeof vi.fn>;
  } {
    return {
      rewarm: vi.fn(async () => {}),
      refine: vi.fn(async (_m: Memory, _q: string) => 'Priya has a peanut allergy; avoid at the party.'),
      persistSummary: vi.fn(async () => {}),
      reEmbed: vi.fn(async () => {}),
      ...over,
    } as never;
  }

  // AC1: a recalled memory's access_count bumps and it re-warms toward HOT.
  it('re-warms every cited memory with a freshly-recomputed heat', async () => {
    const deps = spyDeps();
    const cited = [memory({ id: 'm-1' }), memory({ id: 'm-2', accessCount: 0 })];
    const out = await applyRecallRewrite(deps, { userId: 'u-1', query: 'priya peanut allergy', cited });

    expect(out.rewarmed).toEqual(['m-1', 'm-2']);
    expect(deps.rewarm).toHaveBeenCalledTimes(2);
    // Each re-warm gets the memory's own recomputed heat.
    expect(deps.rewarm).toHaveBeenCalledWith('u-1', 'm-1', rewarmedHeat(cited[0]!));
    expect(deps.rewarm).toHaveBeenCalledWith('u-1', 'm-2', rewarmedHeat(cited[1]!));
  });

  // AC2: a context-adding recall rewrites summary, bumps version, appends provenance.
  it('refines the summary and persists it with cause "recall" when context is added', async () => {
    const deps = spyDeps();
    const cited = [memory({ id: 'm-1', summary: 'Priya has a peanut allergy.' })];
    const out = await applyRecallRewrite(deps, {
      userId: 'u-1',
      query: 'what to avoid at the birthday party', // new context words
      cited,
    });

    expect(out.refined).toEqual(['m-1']);
    expect(deps.refine).toHaveBeenCalledOnce();
    expect(deps.persistSummary).toHaveBeenCalledWith(
      'm-1',
      'Priya has a peanut allergy; avoid at the party.',
      'recall',
    );
    // Summary changed ⇒ re-embed the new summary (re-enter the write path).
    expect(deps.reEmbed).toHaveBeenCalledOnce();
  });

  it('a recall with no new context only re-warms — no summary rewrite', async () => {
    const deps = spyDeps();
    const cited = [memory({ summary: 'Priya has a peanut allergy' })];
    const out = await applyRecallRewrite(deps, { userId: 'u-1', query: 'priya peanut allergy', cited });

    expect(out.rewarmed).toEqual(['m-1']);
    expect(out.refined).toEqual([]);
    expect(deps.refine).not.toHaveBeenCalled();
    expect(deps.persistSummary).not.toHaveBeenCalled();
    expect(deps.reEmbed).not.toHaveBeenCalled();
  });

  it('skips the rewrite when the refiner returns an unchanged summary (no-op)', async () => {
    const deps = spyDeps({ refine: vi.fn(async (m: Memory) => m.summary ?? '') });
    const cited = [memory({ summary: 'Priya has a peanut allergy.' })];
    const out = await applyRecallRewrite(deps, { userId: 'u-1', query: 'a new party detail', cited });

    expect(out.refined).toEqual([]); // unchanged summary ⇒ no version bump, no re-embed
    expect(deps.persistSummary).not.toHaveBeenCalled();
    expect(deps.reEmbed).not.toHaveBeenCalled();
    expect(deps.rewarm).toHaveBeenCalledOnce(); // but it still re-warms
  });

  it('does nothing on an empty citation set', async () => {
    const deps = spyDeps();
    const out = await applyRecallRewrite(deps, { userId: 'u-1', query: 'q', cited: [] });
    expect(out).toEqual({ rewarmed: [], refined: [] });
    expect(deps.rewarm).not.toHaveBeenCalled();
  });
});
