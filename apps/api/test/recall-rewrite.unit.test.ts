import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Recall is a rewrite (§05.8, #147) — the SERVICE wiring. Hermetic: repository +
 * embedder + router are mocked, so no DB/network. We assert that a successful
 * `ask()` fires the post-recall re-warm (bump access + heat toward HOT) and that
 * it runs OFF the hot path — the answer returns even while the re-warm is still
 * pending (proving it is fire-and-forget, never awaited).
 */

const completeMock = vi.fn(async () => ({ answer: 'grounded answer [m1]', usedIds: ['m1'] }));

// A controllable re-warm: it does not resolve until we release it, so if `ask()`
// awaited it the call would hang (and the test would time out).
let releaseRewarm: () => void;
let rewarmCalled: boolean;
const recordAccessMock = vi.fn(
  () =>
    new Promise((resolve) => {
      rewarmCalled = true;
      releaseRewarm = () => resolve(null);
    }),
);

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
    // One public hit that grounds the answer, so recall reaches the rewrite.
    searchByVector: async () => [
      {
        memory: {
          id: 'm1',
          type: 'semantic',
          text: 'Priya is allergic to peanuts',
          summary: 'Priya has a peanut allergy',
          isPrivate: false,
          accessCount: 1,
          salience: 0.6,
          tier: 'cool',
          heat: 0.3,
          tags: [],
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        score: 0.9,
      },
    ],
    recordAccess: recordAccessMock,
    setSummaryWithProvenance: vi.fn(async () => {}),
    setEmbedding: vi.fn(async () => {}),
    // #248: ask() derives graph seeds for OPEN queries; no seeds → graph degrades.
    findSeedEntities: async () => [],
    // #259: ask() fire-and-forgets the co-activation log; stub so it's a no-op.
    recordCoactivation: async () => {},
    // #265: ask() may hydrate + persist conversation turns; stubs so it's a no-op.
    getTurnsForSession: async () => [],
    appendTurns: async () => {},
  },
}));

describe('recall-is-rewrite service wiring (#147)', () => {
  beforeEach(() => {
    completeMock.mockClear();
    recordAccessMock.mockClear();
    rewarmCalled = false;
    releaseRewarm = () => {};
  });

  afterEach(() => {
    releaseRewarm(); // let any pending re-warm settle so no promise leaks
  });

  // AC1 + AC3: recall re-warms the cited memory, and does so OFF the hot path.
  it('fires the re-warm after the answer returns, without blocking on it', async () => {
    const { memoryService } = await import('../src/modules/memory/memory.service.js');
    const res = await memoryService.ask('user-1', { query: 'peanut allergy', limit: 5 });

    // The answer came back with a citation even though the re-warm has NOT
    // resolved yet — proof the rewrite is fire-and-forget (not awaited).
    expect(res.citations.map((c) => c.memory.id)).toContain('m1');
    expect(res.confidence).toBeGreaterThan(0);

    // Flush microtasks so the fired rewrite gets to run.
    await Promise.resolve();
    await Promise.resolve();

    // AC1: it re-warmed the cited memory with a recomputed heat (a real number).
    expect(rewarmCalled).toBe(true);
    expect(recordAccessMock).toHaveBeenCalledWith('user-1', 'm1', expect.any(Number));
    const heatArg = recordAccessMock.mock.calls[0]![2] as number;
    expect(heatArg).toBeGreaterThan(0);
  });
});
