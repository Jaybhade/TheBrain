import {
  type HeatSignals,
  type RetrievalWeights,
  type Tier,
  TIER_THRESHOLDS,
  TIERS,
} from '@thebrain/types';

/** Default half-life for recency decay: 7 days, in milliseconds. */
export const DEFAULT_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** Default hybrid-retrieval weights (α vector, β bm25, γ graph, δ heat). */
export const DEFAULT_RETRIEVAL_WEIGHTS: RetrievalWeights = {
  vector: 0.5,
  bm25: 0.2,
  graph: 0.15,
  heat: 0.15,
};

/**
 * Exponential recency decay in [0, 1]: 1.0 at Δt=0, 0.5 at one half-life.
 *   recency_decay(Δt) = 2 ^ (-Δt / half_life)
 */
export function recencyDecay(deltaMs: number, halfLifeMs = DEFAULT_HALF_LIFE_MS): number {
  if (deltaMs <= 0) return 1;
  return Math.pow(2, -deltaMs / halfLifeMs);
}

/**
 * The MNEMO heat function, normalised to [0, 1]:
 *   heat(m) = recency_decay(Δt, half_life) · log(1 + freq) · salience
 * The log term is squashed so heat stays bounded as frequency grows.
 */
export function computeHeat(signals: HeatSignals, halfLifeMs = DEFAULT_HALF_LIFE_MS): number {
  const recency = recencyDecay(signals.lastAccessedMsAgo, halfLifeMs);
  const freqBoost = Math.log1p(signals.frequency) / Math.log1p(signals.frequency + 1) + 0.5;
  const raw = recency * Math.min(freqBoost, 1) * signals.salience;
  return clamp01(raw);
}

/** Bucket a heat value into a storage tier. */
export function tierForHeat(heat: number): Tier {
  for (const tier of TIERS) {
    if (heat >= TIER_THRESHOLDS[tier]) return tier;
  }
  return 'frozen';
}

/**
 * Hybrid retrieval score:
 *   score = α·vector_sim + β·bm25 + γ·graph_prox + δ·heat
 * All component scores are expected in [0, 1].
 */
export function retrievalScore(
  components: { vectorSim: number; bm25: number; graphProx: number; heat: number },
  weights: RetrievalWeights = DEFAULT_RETRIEVAL_WEIGHTS,
): number {
  return (
    weights.vector * components.vectorSim +
    weights.bm25 * components.bm25 +
    weights.graph * components.graphProx +
    weights.heat * components.heat
  );
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}
