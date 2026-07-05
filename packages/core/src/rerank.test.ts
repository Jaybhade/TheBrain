import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HEAT_DELTA,
  DEFAULT_RERANK_WEIGHTS,
  RERANK_SHORTLIST_SIZE,
  type RerankCandidate,
  applyRerank,
  rerankScore,
} from './rerank.js';

describe('rerankScore', () => {
  it('composes final = w_rrf·rrf + w_ce·ce + δ·heat (§05.4)', () => {
    const w = { rrf: 10, ce: 1 };
    const final = rerankScore(0.05, 0.8, 0.6, w, 0.15);
    expect(final).toBeCloseTo(10 * 0.05 + 1 * 0.8 + 0.15 * 0.6, 12);
  });

  it('δ scales the heat bonus; δ≈0 (temporal plan) removes the warmth nudge', () => {
    const w = { rrf: 10, ce: 1 };
    const warm = rerankScore(0.05, 0.5, /*heat*/ 0.9, w, 0);
    const cold = rerankScore(0.05, 0.5, /*heat*/ 0.1, w, 0);
    expect(warm).toBeCloseTo(cold, 12); // δ=0 ⇒ heat cannot move the score
  });
});

describe('applyRerank', () => {
  it('exposes the §05.4 shortlist size (~30) and default weights/δ', () => {
    expect(RERANK_SHORTLIST_SIZE).toBe(30);
    expect(DEFAULT_RERANK_WEIGHTS).toEqual({ rrf: 10, ce: 1 });
    expect(DEFAULT_HEAT_DELTA).toBeCloseTo(0.15, 12);
  });

  it('sorts by composed final descending and echoes the components', () => {
    const cands: RerankCandidate[] = [
      { objectId: 'a', rrf: 0.02, ce: 0.1, heat: 0.1 },
      { objectId: 'b', rrf: 0.05, ce: 0.9, heat: 0.8 }, // strongest on every term
    ];
    const out = applyRerank(cands);
    expect(out.map((h) => h.objectId)).toEqual(['b', 'a']);
    expect(out[0]).toMatchObject({ objectId: 'b', rrf: 0.05, ce: 0.9, heat: 0.8 });
    expect(out[0].final).toBeGreaterThan(out[1].final);
  });

  // AC: the δ·heat bonus is a real nudge — equal rrf + equal ce, warmer wins.
  it('heat nudge breaks a tie between otherwise-equal candidates', () => {
    const cands: RerankCandidate[] = [
      { objectId: 'cold', rrf: 0.03, ce: 0.5, heat: 0.1 },
      { objectId: 'warm', rrf: 0.03, ce: 0.5, heat: 0.9 },
    ];
    const out = applyRerank(cands);
    expect(out[0].objectId).toBe('warm');
    expect(out[0].final).toBeGreaterThan(out[1].final);
  });

  it('treats missing ce/heat as 0 (baseline works before rerank/heat land)', () => {
    const cands: RerankCandidate[] = [
      { objectId: 'x', rrf: 0.05 },
      { objectId: 'y', rrf: 0.02 },
    ];
    const out = applyRerank(cands);
    expect(out.map((h) => h.objectId)).toEqual(['x', 'y']); // pure rrf order
    expect(out[0]).toMatchObject({ ce: 0, heat: 0 });
    expect(out[0].final).toBeCloseTo(10 * 0.05, 12);
  });

  it('is order-stable: ties break by objectId ascending, deterministically', () => {
    const cands: RerankCandidate[] = [
      { objectId: 'b', rrf: 0.04, ce: 0.5, heat: 0.5 },
      { objectId: 'a', rrf: 0.04, ce: 0.5, heat: 0.5 }, // identical score to b
    ];
    expect(applyRerank(cands).map((h) => h.objectId)).toEqual(['a', 'b']);
    // reversed input → same output
    expect(applyRerank([cands[1]!, cands[0]!]).map((h) => h.objectId)).toEqual(['a', 'b']);
  });

  it('honours injected δ and weights (planner-supplied per query)', () => {
    const cands: RerankCandidate[] = [{ objectId: 'a', rrf: 0.05, ce: 0.4, heat: 0.9 }];
    const out = applyRerank(cands, { weights: { rrf: 1, ce: 2 }, delta: 0.5 });
    expect(out[0].final).toBeCloseTo(1 * 0.05 + 2 * 0.4 + 0.5 * 0.9, 12);
  });
});
