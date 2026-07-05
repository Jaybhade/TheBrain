import { describe, expect, it } from 'vitest';
import { RRF_K, type RankedHit, reciprocalRankFusion } from './fusion.js';

/** Build a ranked list from ids in descending-score order (score = 1/(1+idx)). */
function list(...ids: string[]): RankedHit[] {
  return ids.map((objectId, idx) => ({ objectId, score: 1 / (1 + idx) }));
}

describe('reciprocalRankFusion', () => {
  it('exposes K=60 (§05.4, ADR-0007)', () => {
    expect(RRF_K).toBe(60);
  });

  // Acceptance: a doc ranked highly in TWO lists beats a doc ranked #1 in ONE.
  it('rewards agreement across lists: rank-2-in-two beats rank-1-in-one', () => {
    // List A: [top, both]   → both is rank 2
    // List B: [also, both]  → both is rank 2
    // `top` and `also` are each rank 1 in exactly one list.
    const fused = reciprocalRankFusion([list('top', 'both'), list('also', 'both')]);
    const winner = fused[0];
    expect(winner.objectId).toBe('both');
    // both: 1/(60+2) + 1/(60+2); top/also: 1/(60+1) each.
    expect(winner.rrf).toBeCloseTo(2 / 62, 12);
    const top = fused.find((h) => h.objectId === 'top')!;
    expect(top.rrf).toBeCloseTo(1 / 61, 12);
    expect(winner.rrf).toBeGreaterThan(top.rrf);
  });

  // Acceptance: K=60 head-damping — the gap between rank 1 and rank 2 is tiny,
  // so a single list's #1 cannot dominate; contributions are ~flat across the head.
  it('K=60 damps the head: rank-1 vs rank-2 contribution gap is < 2%', () => {
    const r1 = 1 / (RRF_K + 1);
    const r2 = 1 / (RRF_K + 2);
    // Without damping (K=0) the gap is 50% (1/1 vs 1/2). K=60 flattens it to 1/62 ≈ 1.6%,
    // so no single doorway's #1 can dominate the fused head.
    const gap = (r1 - r2) / r1;
    expect(gap).toBeCloseTo(1 / 62, 6);
    expect(gap).toBeLessThan(0.02);
  });

  // Acceptance: identical inputs are order-stable (deterministic output).
  it('is order-stable: identical inputs produce identical output', () => {
    const lists = [list('a', 'b', 'c'), list('c', 'a', 'd')];
    const first = reciprocalRankFusion(lists);
    const second = reciprocalRankFusion(lists);
    expect(second).toEqual(first);
  });

  it('breaks rrf ties deterministically by objectId (not input/platform order)', () => {
    // x and y appear identically ranked (rank 1 in one list each) → equal rrf.
    const forward = reciprocalRankFusion([list('x'), list('y')]);
    const reversed = reciprocalRankFusion([list('y'), list('x')]);
    expect(forward.map((h) => h.objectId)).toEqual(['x', 'y']);
    expect(reversed.map((h) => h.objectId)).toEqual(['x', 'y']);
  });

  it('ranks by POSITION not raw score — never adds a cosine to a bm25', () => {
    // Doc `hi` has a huge score in list A but is rank 2; `lo` has a tiny score
    // but is rank 1 in both lists. Rank fusion must favour `lo` (2 lists) despite
    // its microscopic raw scores — proving scores are used only to derive rank.
    const a: RankedHit[] = [
      { objectId: 'lo', score: 0.0001 },
      { objectId: 'hi', score: 999 },
    ];
    const b: RankedHit[] = [{ objectId: 'lo', score: 0.0002 }];
    const fused = reciprocalRankFusion([a, b]);
    expect(fused[0].objectId).toBe('lo');
  });

  it('sorts each list by score descending to assign ranks (input order agnostic)', () => {
    // Same two docs, one list gives them out of score order — rank must follow score.
    const unsorted: RankedHit[] = [
      { objectId: 'weak', score: 0.1 },
      { objectId: 'strong', score: 0.9 },
    ];
    const fused = reciprocalRankFusion([unsorted]);
    expect(fused[0].objectId).toBe('strong'); // rank 1 → 1/61
    expect(fused[0].rrf).toBeCloseTo(1 / 61, 12);
    expect(fused[1].rrf).toBeCloseTo(1 / 62, 12);
  });

  it('dedupes an id repeated within one list, keeping its best (highest) rank', () => {
    const dupe: RankedHit[] = [
      { objectId: 'z', score: 0.9 }, // rank 1
      { objectId: 'other', score: 0.5 }, // rank 2
      { objectId: 'z', score: 0.1 }, // rank 3 — ignored; z already counted at rank 1
    ];
    const fused = reciprocalRankFusion([dupe]);
    const z = fused.find((h) => h.objectId === 'z')!;
    expect(z.rrf).toBeCloseTo(1 / 61, 12); // rank 1 only, not 1/61 + 1/63
  });

  it('handles empty and all-empty inputs gracefully', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([[], []])).toEqual([]);
    expect(reciprocalRankFusion([list('solo'), []])).toEqual([
      { objectId: 'solo', rrf: 1 / 61 },
    ]);
  });

  it('accepts a custom K', () => {
    const fused = reciprocalRankFusion([list('a')], 0);
    expect(fused[0].rrf).toBeCloseTo(1 / 1, 12); // 1/(0+1)
  });
});
