import { z } from 'zod';
import { type MemoryType, type Tier, memoryTypeSchema } from './memory.js';

/**
 * The heat / tiering model — the heart of the MNEMO spec (§06).
 *
 *   hl   = HALF_LIFE[type] · (1 + salience)        // salience stretches half-life
 *   λ    = ln2 / hl ;  λ_eff = λ · (1 + overdue_days)  // §06.7 forgetting GC
 *   rec  = exp(−λ_eff · Δt_days)                    // f₁ — Ebbinghaus decay
 *   freq = log(1 + access_count) / user_freq_norm  // f₂ — damped + normalised
 *   heat = clamp(rec · freq · salience, 0, 1)      // f₁ · f₂ · f₃
 *   retrieval_score  = α·vector_sim + β·bm25 + γ·graph_prox + δ·heat
 *   tier             = bucket(heat) → { hot · warm · cool · cold · frozen }
 *
 * Heat is a real, recomputed column: it decides which physical store a memory
 * lives in and how it ranks at recall time.
 */

/**
 * Inclusive lower-bound heat thresholds for each tier, hottest first — retuned
 * to the §06.2 bands (HOT ≥0.60 · WARM 0.30–0.60 · COOL 0.12–0.30 · COLD
 * 0.04–0.12 · FROZEN <0.04). Per ADR-0003; the bands are logarithmic by intent.
 */
export const TIER_THRESHOLDS: Readonly<Record<Tier, number>> = {
  hot: 0.6,
  warm: 0.3,
  cool: 0.12,
  cold: 0.04,
  frozen: 0,
};

/**
 * Per-type half-lives in DAYS — the recency-decay constant per memory type
 * (§06.1, finalized in ADR-0003 over the code's 5-type taxonomy). A `semantic`
 * fact barely decays (365 d); a `prospective` intention goes stale fast (3 d).
 * The effective half-life is stretched by salience: `HALF_LIFE[type]·(1+salience)`.
 */
export const HALF_LIFE: Readonly<Record<MemoryType, number>> = {
  prospective: 3,
  episodic: 14,
  emotional: 30,
  procedural: 180,
  semantic: 365,
};

/** Weights for the hybrid retrieval score (α, β, γ, δ). */
export const retrievalWeightsSchema = z.object({
  vector: z.number().min(0).max(1),
  bm25: z.number().min(0).max(1),
  graph: z.number().min(0).max(1),
  heat: z.number().min(0).max(1),
});
export type RetrievalWeights = z.infer<typeof retrievalWeightsSchema>;

/** Inputs to the §06.1 heat function for a single memory. */
export const heatSignalsSchema = z.object({
  /** Memory type — selects the per-type half-life from {@link HALF_LIFE}. */
  type: memoryTypeSchema,
  /** Milliseconds since the memory was last accessed (Δt; converted to days). */
  lastAccessedMsAgo: z.number().nonnegative(),
  /** Access counter — the `access_count` on the metadata row (f₂'s input). */
  accessCount: z.number().int().nonnegative(),
  /** Importance in [0, 1], assigned at encode time (f₃, and stretches the half-life). */
  salience: z.number().min(0).max(1),
  /**
   * Days a memory is past its `ttl_at` (forgetting GC, §06.7). When > 0 the decay
   * rate accelerates — `λ_eff = λ · (1 + overdueDays)` — so an overdue object cools
   * (and demotes) faster. Defaults to 0 ⇒ `λ_eff = λ` (pre-#134 behaviour), so
   * callers that never set a TTL are unchanged. `ttl_at` is set at capture by #99's
   * `resolveTtl`; the recompute job (#132) supplies this from `(now − ttl_at)`.
   * Optional so every pre-#134 caller compiles unchanged; `computeHeat` treats
   * `undefined` as 0 ⇒ `λ_eff = λ`.
   */
  overdueDays: z.number().nonnegative().optional(),
});
export type HeatSignals = z.infer<typeof heatSignalsSchema>;
