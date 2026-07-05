import { describe, expect, it } from 'vitest';
import { type RankedHit, applyRerank, reciprocalRankFusion } from '@thebrain/core';
import { FakeRerankProvider, getRerankProvider } from './index.js';

/**
 * Hermetic, network-free tests for the cross-encoder rerank seam (#142, §05.4).
 * They exercise the full fuse → rerank → blend path with the deterministic FAKE
 * reranker and reproduce the §05.4 worked example: query
 * "what did the doctor say about the dosage?" over four candidates, where
 * `m-7740` ("dose of optimism for the Q3 deck") is a lexical false friend BM25
 * loves but the answer buries.
 */

const QUERY = 'what did Dr Reyes say about the dosage';

/** Candidate summaries the cross-encoder reads jointly with the query (§05.5). */
const SUMMARIES: Record<string, string> = {
  'm-4471': 'Dr Reyes prescribed a dosage of 5mg not 10mg in the mornings',
  'm-3120': 'called the pharmacy about the dosage refill',
  'm-2096': 'the dosage felt off last spring and left me tired',
  'm-7740': 'a dose of optimism for the Q3 deck', // lexical false friend
};

/** Per-tier heat (#78) from the §05.4 table: m-4471 warm, m-7740 cold. */
const HEAT: Record<string, number> = { 'm-4471': 0.71, 'm-3120': 0.5, 'm-2096': 0.12, 'm-7740': 0.33 };

/** Build a ranked doorway list from ids in descending-score order. */
function list(...ids: string[]): RankedHit[] {
  return ids.map((objectId, idx) => ({ objectId, score: 1 / (1 + idx) }));
}

// The four doorway lists from the §05.4 table, ordered by each doorway's own
// signal. m-7740 tops nothing but BM25's #2 — and is absent from the graph
// doorway (graph_prox 0.00 ⇒ not connected).
const VECTOR = list('m-4471', 'm-2096', 'm-3120', 'm-7740'); // by vec_sim
const BM25 = list('m-4471', 'm-7740', 'm-3120', 'm-2096'); // by bm25
const GRAPH = list('m-4471', 'm-3120', 'm-2096'); // by graph_prox

/** Fuse the doorways, run the fake reranker, blend into the final order. */
async function recall(opts?: { withRerank?: boolean }) {
  const fused = reciprocalRankFusion([VECTOR, BM25, GRAPH]);

  let ceById: Record<string, number> = {};
  if (opts?.withRerank ?? true) {
    const scores = await new FakeRerankProvider().rerank(
      QUERY,
      fused.map((h) => ({ objectId: h.objectId, text: SUMMARIES[h.objectId]! })),
    );
    ceById = Object.fromEntries(scores.map((s) => [s.objectId, s.score]));
  }

  return applyRerank(
    fused.map((h) => ({ objectId: h.objectId, rrf: h.rrf, ce: ceById[h.objectId], heat: HEAT[h.objectId] })),
  );
}

describe('cross-encoder rerank — §05.4 worked example (fake reranker)', () => {
  it('orders m-4471 first and buries the lexical false friend m-7740 last', async () => {
    const ranked = await recall();
    const order = ranked.map((h) => h.objectId);
    expect(order[0]).toBe('m-4471');
    expect(order.at(-1)).toBe('m-7740');
    // The full order matches the §05.4 table.
    expect(order).toEqual(['m-4471', 'm-3120', 'm-2096', 'm-7740']);
  });

  it('the fake cross-encoder independently flags the false friend (lowest ce, m-4471 highest)', async () => {
    const scores = await new FakeRerankProvider().rerank(
      QUERY,
      Object.entries(SUMMARIES).map(([objectId, text]) => ({ objectId, text })),
    );
    const ce = Object.fromEntries(scores.map((s) => [s.objectId, s.score]));
    expect(ce['m-7740']).toBe(0); // "dose" ≠ "dosage": surface forms differ ⇒ no overlap
    expect(ce['m-4471']).toBeGreaterThan(ce['m-3120']!);
    expect(ce['m-3120']).toBeGreaterThan(ce['m-2096']!);
    expect(ce['m-2096']).toBeGreaterThan(ce['m-7740']!);
  });

  it('baseline (no rerank key) still produces a sane order — no crash, m-7740 not first', async () => {
    const ranked = await recall({ withRerank: false });
    const order = ranked.map((h) => h.objectId);
    expect(order[0]).toBe('m-4471'); // RRF + δ·heat alone still leads with m-4471
    expect(order).not.toContain(undefined);
    expect(ranked.every((h) => h.ce === 0)).toBe(true); // no ce term applied
  });

  it('the δ·heat nudge is real: within the shortlist, warmth lifts a tied candidate', async () => {
    // Two candidates identical but for heat → the warmer ranks higher.
    const ranked = applyRerank([
      { objectId: 'cool', rrf: 0.03, ce: 0.4, heat: 0.1 },
      { objectId: 'warm', rrf: 0.03, ce: 0.4, heat: 0.9 },
    ]);
    expect(ranked[0]!.objectId).toBe('warm');
  });
});

describe('rerank provider factory', () => {
  it('falls back to the deterministic fake offline (no reranker key in test env)', () => {
    const provider = getRerankProvider();
    expect(provider).toBeInstanceOf(FakeRerankProvider);
    expect(provider.isThirdParty).toBe(false);
  });

  it('FakeRerankProvider is deterministic and never invents an id', async () => {
    const docs = [
      { objectId: 'a', text: 'dosage schedule for the morning' },
      { objectId: 'b', text: 'unrelated grocery list' },
    ];
    const first = await new FakeRerankProvider().rerank(QUERY, docs);
    const second = await new FakeRerankProvider().rerank(QUERY, docs);
    expect(first).toEqual(second);
    expect(first.map((s) => s.objectId).sort()).toEqual(['a', 'b']);
    expect(first.every((s) => s.score >= 0 && s.score <= 1)).toBe(true);
  });
});
