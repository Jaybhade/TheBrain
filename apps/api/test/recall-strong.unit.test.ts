import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * AC1 (#108) — recall routes through the STRONG class (ADR-0002 §12). Hermetic:
 * the repository + embedder + router are mocked, so no DB / network is touched.
 * We assert `memoryService.ask` calls `router.complete` with `class: 'strong'`
 * and threads the caller's `userId` (so recall is billed/costed via #106/#107).
 */
const completeMock = vi.fn(async () => ({ answer: 'grounded answer', usedIds: ['m1'] }));

vi.mock('../src/platform/model-router/index.js', () => ({
  router: { complete: completeMock },
}));

vi.mock('../src/modules/memory/embedding/index.js', () => ({
  getEmbeddingProvider: () => ({ embed: async (xs: string[]) => xs.map(() => [0.1, 0.2, 0.3]) }),
  // The ask path embeds the QUESTION via `embedQueries` (#319), which routes to a
  // provider's asymmetric query path when it has one. This stub mirrors the real
  // helper's fallback: no `embedQuery` on the provider → plain `embed`.
  embedQueries: async (provider: { embed: (xs: string[]) => Promise<number[][]> }, xs: string[]) =>
    provider.embed(xs),
}));

vi.mock('../src/modules/memory/memory.repository.js', () => ({
  memoryRepository: {
    // One public hit above threshold so recall reaches the router.
    searchByVector: async () => [
      { memory: { id: 'm1', text: 'Priya is allergic to peanuts', isPrivate: false }, score: 0.9 },
    ],
    // #248: ask() derives graph seeds for OPEN queries; no seeds → graph degrades.
    findSeedEntities: async () => [],
    // #259: ask() fire-and-forgets the co-activation log; stub so it's a no-op.
    recordCoactivation: async () => {},
    // #265: ask() may hydrate + persist conversation turns; stubs so it's a no-op.
    getTurnsForSession: async () => [],
    appendTurns: async () => {},
  },
}));

describe('recall → strong (AC1, #108)', () => {
  beforeEach(() => {
    completeMock.mockClear();
  });

  it('routes ask() through router.complete with class "strong" and the userId', async () => {
    const { memoryService } = await import('../src/modules/memory/memory.service.js');
    await memoryService.ask('user-42', { query: 'what is Priya allergic to?', limit: 5 });

    expect(completeMock).toHaveBeenCalledTimes(1);
    const args = completeMock.mock.calls[0]![0] as {
      class: string;
      userId: string;
      query: string;
      contexts: { id: string }[];
    };
    // The cardinal-sin counterpart: recall EARNS the strong class (per-query, not per-capture).
    expect(args.class).toBe('strong');
    // userId threaded → recall is billed/costed (#106/#107).
    expect(args.userId).toBe('user-42');
    expect(args.query).toBe('what is Priya allergic to?');
    expect(args.contexts).toEqual([{ id: 'm1', text: 'Priya is allergic to peanuts' }]);
  });
});
