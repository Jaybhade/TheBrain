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
 *   hl    = HALF_LIFE[type] · (1 + salience)        // salience stretches half-life
 *   λ     = ln2 / hl
 *   λ_eff = λ · (1 + overdue_days)                  // §06.7 forgetting GC — faster past ttl_at
 *   rec   = exp(−λ_eff · Δt_days)                   // f₁ ∈ (0,1], resets to 1 on access
 *   freq  = log(1 + access_count) / user_freq_norm  // f₂ — damped + normalised
 *   heat  = clamp(rec · freq · salience, 0, 1)      // f₁ · f₂ · f₃
 *
 * Pure and deterministic: a `semantic` object decays far slower than an
 * `episodic` one with identical signals, and higher salience cools either
 * slower (longer effective half-life). `userFreqNorm` defaults to
 * {@link DEFAULT_USER_FREQ_NORM} until per-user stats land (ADR-0003).
 *
 * Forgetting GC (§06.7, #134): `signals.overdueDays` (days past `ttl_at`) inflates
 * the decay rate to `λ_eff = λ · (1 + overdueDays)`, so an overdue object cools —
 * and thus demotes / loses index priority — faster. It defaults to 0, giving
 * `λ_eff = λ` and BYTE-IDENTICAL results for every pre-#134 caller. This only
 * decays reachability; nothing here deletes the source row.
 */
export function computeHeat(
  signals: HeatSignals,
  userFreqNorm = DEFAULT_USER_FREQ_NORM,
): number {
  const hlDays = HALF_LIFE[signals.type] * (1 + signals.salience);
  const lambda = Math.LN2 / hlDays;
  // Accelerate decay once past ttl_at (§06.7); overdueDays ≥ 0, default 0 ⇒ λ_eff = λ.
  const lambdaEff = lambda * (1 + Math.max(0, signals.overdueDays ?? 0));
  const deltaDays = Math.max(0, signals.lastAccessedMsAgo) / MS_PER_DAY;
  const rec = Math.exp(-lambdaEff * deltaDays);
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
 * Hysteresis dead-band width (§06.5, ADR-0003): the total gap between a boundary's
 * promote and demote thresholds. Split symmetrically around each `TIER_THRESHOLDS`
 * boundary `T` — promote at `T + TIER_DEAD_BAND/2`, demote at `T − TIER_DEAD_BAND/2`
 * — so heat jittering within ±0.01 of a boundary never migrates.
 */
export const TIER_DEAD_BAND = 0.02;

/**
 * Anti-thrash tier bucketer (§06.5, ADR-0003): pick a tier for `heat` given the
 * object's `currentTier`, applying a {@link TIER_DEAD_BAND} of hysteresis so an
 * object only MOVES when heat clears the band in the direction of the move —
 * otherwise it STAYS put. This damps the flapping that raw {@link tierForHeat}
 * would produce for heat sitting right on a boundary.
 *
 * The split is symmetric around each boundary `T` (half the band each side):
 *   - PROMOTE (enter a hotter tier than `currentTier`): require
 *     `heat ≥ T + TIER_DEAD_BAND/2`, where `T` is the hotter tier's threshold.
 *   - DEMOTE (leave `currentTier` for a colder tier): require
 *     `heat < currentTierThreshold − TIER_DEAD_BAND/2`.
 *   - Otherwise return `currentTier` (stay). Net effect: heat jittering within
 *     ±(TIER_DEAD_BAND/2) of a boundary keeps `currentTier` (no migrate).
 *
 * Only damps AUTOMATIC drift — the on-access re-warm (#131) forces HOT directly
 * and never calls this. This is a PURE function of (heat, currentTier); it does
 * NOT apply the Phase-1 below-COOL floor (the caller composes that — see the
 * recompute job's `floorTier`), keeping the two concerns separately testable.
 */
export function bucketWithHysteresis(heat: number, currentTier: Tier): Tier {
  const half = TIER_DEAD_BAND / 2;
  const naive = tierForHeat(heat);
  const naiveRank = TIERS.indexOf(naive);
  const currentRank = TIERS.indexOf(currentTier);

  if (naiveRank < currentRank) {
    // The raw bucket is HOTTER than the current tier ⇒ a candidate PROMOTION.
    // Only promote if heat clears the hotter tier's promote threshold (T + half);
    // otherwise the move is inside the dead-band, so stay put.
    return heat >= TIER_THRESHOLDS[naive] + half ? naive : currentTier;
  }
  if (naiveRank > currentRank) {
    // The raw bucket is COLDER than the current tier ⇒ a candidate DEMOTION. Only
    // demote if heat has dropped below the current tier's demote threshold
    // (its own lower bound − half); otherwise stay put within the dead-band.
    return heat < TIER_THRESHOLDS[currentTier] - half ? naive : currentTier;
  }
  // Raw bucket already equals the current tier — no move.
  return currentTier;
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
