import {
  HALF_LIFE,
  type HeatSignals,
  type RetrievalWeights,
  type Tier,
  TIER_THRESHOLDS,
  TIERS,
} from '@thebrain/types';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Per-user frequency normaliser for the f₂ term: `freq = log(1+access_count) /
 * user_freq_norm`. Per ADR-0003 (open question 2) this is a per-user cached
 * `log(1 + max_access_count)`, refreshed by the scheduled recompute job — that
 * per-user statistic does not exist at this phase, so we use a constant default
 * that keeps the function pure. The value reproduces the §06.1 worked example
 * (`access_count = 1` ⇒ `freq = log(2)/DEFAULT_USER_FREQ_NORM ≈ 0.4`), i.e. a
 * small-corpus seed equivalent to `log(1 + max_access_count)` for max ≈ 4.66.
 */
export const DEFAULT_USER_FREQ_NORM = Math.LN2 / 0.4;

/** Default hybrid-retrieval weights (α vector, β bm25, γ graph, δ heat). */
export const DEFAULT_RETRIEVAL_WEIGHTS: RetrievalWeights = {
  vector: 0.5,
  bm25: 0.2,
  graph: 0.15,
  heat: 0.15,
};

/**
 * The MNEMO heat function (§06.1), normalised to [0, 1]:
 *
 *   hl   = HALF_LIFE[type] · (1 + salience)        // salience stretches half-life
 *   λ    = ln2 / hl
 *   rec  = exp(−λ · Δt_days)                        // f₁ ∈ (0,1], resets to 1 on access
 *   freq = log(1 + access_count) / user_freq_norm  // f₂ — damped + normalised
 *   heat = clamp(rec · freq · salience, 0, 1)      // f₁ · f₂ · f₃
 *
 * Pure and deterministic: a `semantic` object decays far slower than an
 * `episodic` one with identical signals, and higher salience cools either
 * slower (longer effective half-life). `userFreqNorm` defaults to
 * {@link DEFAULT_USER_FREQ_NORM} until per-user stats land (ADR-0003).
 */
export function computeHeat(
  signals: HeatSignals,
  userFreqNorm = DEFAULT_USER_FREQ_NORM,
): number {
  const hlDays = HALF_LIFE[signals.type] * (1 + signals.salience);
  const lambda = Math.LN2 / hlDays;
  const deltaDays = Math.max(0, signals.lastAccessedMsAgo) / MS_PER_DAY;
  const rec = Math.exp(-lambda * deltaDays);
  const freq = Math.log1p(signals.accessCount) / userFreqNorm;
  return clamp01(rec * freq * signals.salience);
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
