/**
 * Rerank scoring composition (§05.4, ADR-0007) — the third read-path move, after
 * the doorway fan-out (#140) and Reciprocal Rank Fusion ({@link reciprocalRankFusion},
 * #141). RRF gives a scale-free base ordering; this layer *refines* the fused
 * shortlist by re-scoring each candidate jointly against the query with a
 * cross-encoder and adding the warmth nudge:
 *
 *   final(d) = w_rrf · rrf(d) + w_ce · ce(query, d.summary) + δ · heat(d)
 *
 * The cross-encoder (`ce`) is the one new model capability — wired as a
 * fake-by-default seam in `apps/api` (see #142). This module owns only the pure,
 * deterministic MATH of the composition so the API, workers and tests all blend
 * the three signals the same way — it never touches a model, a DB, or a clock.
 *
 * Scales differ deliberately: `rrf` is small (a doc topping N doorways ≈ N/(K+1),
 * so ≈0.016–0.066 for K=60), while `ce` and `heat` are in [0, 1]. The default
 * weights bring them to comparable influence; `δ` (the heat weight) comes from
 * the planner per query (≈0 for a temporal plan, where warmth is irrelevant).
 * These are Phase-1 SEED weights — the recall eval harness (#148) tunes them.
 */

/** The cross-encoder reranks only this many top-RRF candidates, never the corpus (§05.4). */
export const RERANK_SHORTLIST_SIZE = 30;

/** The two static blend weights. `δ` (heat) is dynamic (planner) — see {@link applyRerank}. */
export interface RerankWeights {
  /** Weight on the fused RRF base score. */
  readonly rrf: number;
  /** Weight on the cross-encoder relevance score. */
  readonly ce: number;
}

/**
 * Phase-1 seed weights. `rrf` is scaled up (×10) because RRF scores are ~0.05
 * while `ce` is [0, 1]; this puts the fused base and the cross-encoder on
 * comparable footing. Tuned later by the #148 eval harness.
 */
export const DEFAULT_RERANK_WEIGHTS: RerankWeights = { rrf: 10, ce: 1 };

/**
 * Default heat weight `δ` when the planner supplies none. Matches the hybrid
 * retrieval heat weight (`DEFAULT_RETRIEVAL_WEIGHTS.heat`, §06) so warmth is a
 * NUDGE, not a driver. A temporal plan passes δ≈0 (recency, not warmth, ranks).
 */
export const DEFAULT_HEAT_DELTA = 0.15;

/** A fused candidate entering the rerank blend. `ce`/`heat` default to 0 if absent. */
export interface RerankCandidate {
  objectId: string;
  /** Fused Reciprocal Rank Fusion score (from {@link reciprocalRankFusion}). */
  rrf: number;
  /** Cross-encoder relevance in [0, 1]; 0 (or omitted) ⇒ no reranker signal (baseline). */
  ce?: number;
  /** Per-tier heat in [0, 1] (#78); 0 (or omitted) ⇒ no warmth nudge. */
  heat?: number;
}

/** A reranked result: the composed `final` plus the components it was built from. */
export interface RerankedHit {
  objectId: string;
  final: number;
  rrf: number;
  ce: number;
  heat: number;
}

/**
 * The §05.4 blend for a single candidate: `w_rrf·rrf + w_ce·ce + δ·heat`. Pure.
 * `δ` is passed explicitly because it is a per-query planner output, not a static
 * weight (≈0 for a temporal plan, where warmth should not tilt the ranking).
 */
export function rerankScore(
  rrf: number,
  ce: number,
  heat: number,
  weights: RerankWeights,
  delta: number,
): number {
  return weights.rrf * rrf + weights.ce * ce + delta * heat;
}

/** Options for {@link applyRerank}: planner-supplied `delta` and overridable `weights`. */
export interface ApplyRerankOptions {
  weights?: RerankWeights;
  /** Heat weight `δ` for this query (planner output). Defaults to {@link DEFAULT_HEAT_DELTA}. */
  delta?: number;
}

/**
 * Compose the final rerank order over a fused shortlist (§05.4). Each candidate's
 * `final` is {@link rerankScore} of its `rrf` + cross-encoder `ce` + `δ·heat`;
 * missing `ce`/`heat` count as 0, so the BASELINE (no reranker, no heat yet) is a
 * clean `w_rrf·rrf` ordering that still works. Returns candidates sorted by
 * `final` descending, echoing the components used.
 *
 * Deterministic: ties on `final` break by `objectId` ascending, so identical
 * inputs always produce byte-identical output (the §05.4 order-stability rule),
 * regardless of platform sort stability. The caller reranks only the top
 * {@link RERANK_SHORTLIST_SIZE} by RRF — this function does not re-slice; it
 * blends whatever shortlist it is given.
 */
export function applyRerank(
  candidates: readonly RerankCandidate[],
  options: ApplyRerankOptions = {},
): RerankedHit[] {
  const weights = options.weights ?? DEFAULT_RERANK_WEIGHTS;
  const delta = options.delta ?? DEFAULT_HEAT_DELTA;

  return candidates
    .map(({ objectId, rrf, ce, heat }) => {
      const ceVal = ce ?? 0;
      const heatVal = heat ?? 0;
      return {
        objectId,
        rrf,
        ce: ceVal,
        heat: heatVal,
        final: rerankScore(rrf, ceVal, heatVal, weights, delta),
      };
    })
    .sort((a, b) => b.final - a.final || (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
}
