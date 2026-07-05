/**
 * Reciprocal Rank Fusion (RRF) over the heterogeneous doorway lists (§05.4,
 * ADR-0007). The recall state machine (#140) fans out to N doorways — vector
 * (cosine), keyword (bm25), graph (graph_prox), temporal (ts) — each returning
 * its own `[{objectId, score}]` list. Those scores are NOT comparable across
 * doorways (a cosine similarity is not a BM25 score), so we fuse by **rank
 * position**, never by raw score:
 *
 *   rrf(d) = Σ_i  1 / (K + rank_i(d)),   K = 60
 *
 * where `rank_i(d)` is d's 1-based position in doorway list `i` (∞ / absent if d
 * is not in list `i`). Summing reciprocals is scale-free — it never adds a
 * cosine to a BM25 — and it rewards agreement: a doc that shows up respectably in
 * two lists outranks a doc that tops a single list. `K = 60` damps the head so
 * the difference between rank 1 and rank 2 is tiny (1/61 vs 1/62), preventing any
 * one doorway's #1 from dominating the fused shortlist.
 *
 * This is the fuse node from the read-path state machine (ADR-0007 step 2); the
 * cross-encoder rerank + δ·heat bonus (#142) is layered on top of this output.
 */

/** RRF damping constant (§05.4, ADR-0007). Larger K ⇒ flatter head. */
export const RRF_K = 60;

/** One doorway's hit: an object and that doorway's (non-comparable) raw score. */
export interface RankedHit {
  objectId: string;
  score: number;
}

/** A fused result: the object and its summed reciprocal-rank score. */
export interface FusedHit {
  objectId: string;
  rrf: number;
}

/**
 * Fuse heterogeneous doorway lists into one shortlist by Reciprocal Rank Fusion.
 *
 * Each inner list is treated as a ranked list: ranks are derived by sorting the
 * list by `score` DESCENDING (stably), so callers may pass lists already ordered
 * by score or not — either way rank follows score. Raw score magnitudes are used
 * ONLY to establish per-list rank; they are never summed across lists. An id
 * repeated within a single list contributes only its best (highest) rank.
 *
 * Returns `[{objectId, rrf}]` sorted by `rrf` descending. Ties are broken by
 * `objectId` ascending so identical inputs always produce byte-identical output
 * regardless of platform sort stability (§05.4 order-stability requirement).
 *
 * Pure and deterministic — no network, no DB, no clock.
 */
export function reciprocalRankFusion(
  lists: ReadonlyArray<ReadonlyArray<RankedHit>>,
  k: number = RRF_K,
): FusedHit[] {
  const scores = new Map<string, number>();

  for (const list of lists) {
    // Rank by score descending. Copy first so we never mutate the caller's list;
    // Array.prototype.sort is stable (ES2019+), so equal scores keep input order.
    const ranked = [...list].sort((a, b) => b.score - a.score);

    const seen = new Set<string>();
    let rank = 0;
    for (const hit of ranked) {
      rank += 1;
      // An id repeated within this list keeps only its best (earliest) rank.
      if (seen.has(hit.objectId)) continue;
      seen.add(hit.objectId);
      scores.set(hit.objectId, (scores.get(hit.objectId) ?? 0) + 1 / (k + rank));
    }
  }

  return [...scores.entries()]
    .map(([objectId, rrf]) => ({ objectId, rrf }))
    .sort((a, b) => b.rrf - a.rrf || (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
}
