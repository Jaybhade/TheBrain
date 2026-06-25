import { z } from 'zod';

/**
 * The heat / tiering model — the heart of the MNEMO spec.
 *
 *   heat(m)          = recency_decay(Δt, half_life) · log(1 + freq) · salience
 *   retrieval_score  = α·vector_sim + β·bm25 + γ·graph_prox + δ·heat
 *   tier             = bucket(heat) → { hot · warm · cool · cold · frozen }
 *
 * Heat is a real, recomputed column: it decides which physical store a memory
 * lives in and how it ranks at recall time.
 */

/** Storage tiers, hottest → coldest. */
export const TIERS = ['hot', 'warm', 'cool', 'cold', 'frozen'] as const;
export const tierSchema = z.enum(TIERS);
export type Tier = z.infer<typeof tierSchema>;

/** Inclusive lower-bound heat thresholds for each tier, hottest first. */
export const TIER_THRESHOLDS: Readonly<Record<Tier, number>> = {
  hot: 0.8,
  warm: 0.6,
  cool: 0.4,
  cold: 0.2,
  frozen: 0,
};

/** Weights for the hybrid retrieval score (α, β, γ, δ). */
export const retrievalWeightsSchema = z.object({
  vector: z.number().min(0).max(1),
  bm25: z.number().min(0).max(1),
  graph: z.number().min(0).max(1),
  heat: z.number().min(0).max(1),
});
export type RetrievalWeights = z.infer<typeof retrievalWeightsSchema>;

/** Inputs to the heat function for a single memory. */
export const heatSignalsSchema = z.object({
  /** Milliseconds since the memory was last accessed. */
  lastAccessedMsAgo: z.number().nonnegative(),
  /** Access frequency counter. */
  frequency: z.number().int().nonnegative(),
  /** Importance in [0, 1], assigned at encode time. */
  salience: z.number().min(0).max(1),
});
export type HeatSignals = z.infer<typeof heatSignalsSchema>;
