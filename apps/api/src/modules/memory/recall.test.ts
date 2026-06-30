import { describe, expect, it } from 'vitest';
import { selectCitations } from './recall.js';

/**
 * Pure unit tests for `selectCitations` (#67). No DB / LLM is touched — the
 * citation-selection rule is extracted as a pure, exported function so each
 * acceptance criterion is verifiable in isolation.
 *
 * The bug this guards: a "don't know" answer (empty `usedIds`) must drop ALL
 * citations. The old code fell back to citing every public hit when the LLM
 * grounded its answer in nothing, shipping a stray citation on "I don't know".
 */
describe('selectCitations', () => {
  const hits = [
    { memory: { id: 'a' }, score: 0.91 },
    { memory: { id: 'b' }, score: 0.72 },
    { memory: { id: 'c' }, score: 0.55 },
  ];

  it('returns [] when usedIds is empty (don\'t-know → zero citations)', () => {
    // AC #1: an unrelated query / "I do not know" must ship NO citation,
    // even though public hits passed the retrieval threshold.
    expect(selectCitations(hits, [])).toEqual([]);
  });

  it('returns exactly the named subset, in publicHits order (genuine match cites)', () => {
    // AC #2: a grounded answer still cites precisely the memories it used —
    // order follows publicHits (retrieval order), not usedIds order.
    expect(selectCitations(hits, ['c', 'a'])).toEqual([
      { memory: { id: 'a' }, score: 0.91 },
      { memory: { id: 'c' }, score: 0.55 },
    ]);
  });

  it('ignores ids not present in publicHits (defensive)', () => {
    // A usedId the LLM invents (or that was filtered post-retrieval) must
    // never conjure a citation — citations point only at real retrieved hits.
    expect(selectCitations(hits, ['b', 'zzz'])).toEqual([
      { memory: { id: 'b' }, score: 0.72 },
    ]);
  });
});
