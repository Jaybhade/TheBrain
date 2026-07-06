import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { type J3Deps, type ReembedCandidate, needsReembed, runJ3Decay } from './j3.js';

/**
 * Hermetic tests for the §08 J3 decay/re-tier ORCHESTRATION (#200): it invokes the
 * shared heat recompute and re-embeds the night's changed objects through the
 * content-hash cache (unchanged ones skip). Side effects are injected — no
 * DB/model/network; the real recompute + embed cache are covered by their own
 * suites and the DB integration test.
 */

const NOW = new Date('2026-07-06T12:00:00.000Z');
const hashOf = (s: string) => createHash('sha256').update(s).digest('hex');

function cand(over: Partial<ReembedCandidate> & { id: string }): ReembedCandidate {
  return { summary: `summary ${over.id}`, text: `text ${over.id}`, isPrivate: false, contentHash: null, ...over };
}

describe('needsReembed (content-hash cache)', () => {
  it('is false when the stored hash matches the summary (cache hit → skip)', () => {
    expect(needsReembed(hashOf('same'), 'same')).toBe(false);
  });
  it('is true when the summary changed or was never embedded', () => {
    expect(needsReembed(hashOf('old'), 'new')).toBe(true);
    expect(needsReembed(null, 'fresh')).toBe(true); // never embedded (J1 output)
  });
});

describe('runJ3Decay', () => {
  function deps(candidates: ReembedCandidate[], reEmbed: (c: ReembedCandidate) => Promise<boolean>): J3Deps & {
    recompute: ReturnType<typeof vi.fn>;
  } {
    return {
      recompute: vi.fn(async () => ({ recomputed: 7, reTiered: 2 })),
      loadReembedCandidates: async () => candidates,
      reEmbed: vi.fn(reEmbed),
    } as never;
  }

  it('runs the shared recompute and reports its counts', async () => {
    const d = deps([], async () => false);
    const result = await runJ3Decay(d, { userId: 'u1', now: NOW });
    expect(d.recompute).toHaveBeenCalledWith('u1', NOW);
    expect(result.recomputed).toBe(7);
    expect(result.reTiered).toBe(2);
  });

  // AC: changed objects re-embed; unchanged ones skip (via the cache).
  it('re-embeds changed objects and skips cache-hit / fenced ones', async () => {
    const changed = cand({ id: 'merged-new', contentHash: null }); // J1 output — never embedded
    const unchanged = cand({ id: 'stable', contentHash: hashOf('summary stable') });
    // The injected reEmbed models the production cache: embed only when needed.
    const d = deps([changed, unchanged], async (c) => needsReembed(c.contentHash, c.summary ?? c.text));

    const result = await runJ3Decay(d, { userId: 'u1', now: NOW });
    expect(result.reEmbedded).toBe(1); // only the J1 output
    expect(result.skipped).toBe(1); // the unchanged one
    expect(d.reEmbed).toHaveBeenCalledTimes(2);
  });

  // AC: idempotency — a second run (everything already embedded) re-embeds nothing.
  it('re-embeds nothing when every candidate is already embedded (idempotent)', async () => {
    const embedded = cand({ id: 'x', contentHash: hashOf('summary x') });
    const d = deps([embedded], async (c) => needsReembed(c.contentHash, c.summary ?? c.text));
    const result = await runJ3Decay(d, { userId: 'u1', now: NOW });
    expect(result.reEmbedded).toBe(0);
    expect(result.skipped).toBe(1);
  });
});
