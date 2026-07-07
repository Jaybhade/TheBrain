/**
 * Confidence bands (§05.6, ADR-0007) — read-path node ⑥, the honesty gate. The
 * single most damaging thing a memory system can do is confidently invent a
 * memory you never made, so confidence is a first-class output computed from
 * three independent signals and used to gate whether recall answers, hedges,
 * asks, or refuses:
 *
 *   - RETRIEVAL AGREEMENT — does the top hit appear high in MULTIPLE doorway
 *     lists (strong), or alone in one while the others came back empty (weak)?
 *   - RERANKER MARGIN — a clear cross-encoder gap to #2 (confident) vs. flat,
 *     undifferentiated scores (ambiguous — likely a clarify).
 *   - COVERAGE — does the retrieved evidence actually cover the ask? Coverage is
 *     a NECESSARY condition: if nothing covers the question, no amount of
 *     agreement or margin should manufacture confidence.
 *
 * Bands (deliberately conservative — the honest answer beats the helpful-sounding
 * one when evidence is thin): **≥0.75 answer · 0.45–0.75 hedge/clarify · <0.45
 * honest miss**. This REPLACES the single `RECALL_MIN_SCORE` similarity floor and
 * SUBSUMES #67 (a sub-threshold miss ships no citations).
 *
 * Pure and deterministic — no network, DB, or clock. The recall service supplies
 * the signals; conflict handling (§05.10) is folded in here so a contradiction on
 * the same slot surfaces BOTH candidates with timestamps rather than picking one.
 */

/** Answer band floor: at/above this, answer directly with citations. */
export const CONFIDENCE_ANSWER = 0.75;
/** Miss band ceiling: below this, report an honest miss with no fabrication. */
export const CONFIDENCE_MISS = 0.45;

/** The three §05.6 outcomes. `hedge_clarify` = answer-with-a-hedge OR ask one question. */
export type ConfidenceBand = 'answer' | 'hedge_clarify' | 'miss';

/** The three independent §05.6 signals, each in [0, 1]. */
export interface ConfidenceSignals {
  /** Fraction of opened doorway lists whose top the hit tops — cross-list concurrence. */
  agreement: number;
  /** Normalized cross-encoder (or score) gap between the top hit and #2. */
  margin: number;
  /** Does the evidence cover the ask? A necessary condition — 0 ⇒ confidence 0. */
  coverage: number;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/**
 * Retrieval agreement: the fraction of opened doorway `lists` that contain
 * `topId`. A hit present in every list scores 1 (strong concurrence); one present
 * in a single list of several scores low (weak — "treat with suspicion"). A plan
 * that opened a SINGLE doorway cannot disagree with itself, so it scores 1 —
 * confidence then rests on margin + coverage, not a concurrence it never had.
 */
export function retrievalAgreement(topId: string, lists: readonly (readonly string[])[]): number {
  if (lists.length === 0) return 0;
  const present = lists.filter((list) => list.includes(topId)).length;
  return present / lists.length;
}

/**
 * Compose confidence from the three signals (§05.6). Coverage is the NECESSARY
 * gate — a multiplicative factor, so zero coverage yields zero confidence no
 * matter how much the doorways agreed. Within a covered result, agreement and
 * margin lift confidence over a `0.55` base (agreement weighted a little heavier —
 * concurrence across independent doorways is the strongest signal that a hit is
 * real). All inputs are clamped; the result is in [0, 1].
 */
export function computeConfidence(signals: ConfidenceSignals): number {
  const agreement = clamp01(signals.agreement);
  const margin = clamp01(signals.margin);
  const coverage = clamp01(signals.coverage);
  const lift = 0.55 + 0.45 * (0.6 * agreement + 0.4 * margin);
  return clamp01(coverage * lift);
}

/**
 * Gate a confidence value into its §05.6 band. `bands` lets a caller apply the
 * operator-tuned runtime-config floors (#254) instead of the code defaults; both
 * default to CONFIDENCE_ANSWER / CONFIDENCE_MISS so every existing call (and the
 * pure eval harness) is unchanged.
 */
export function bandFor(
  confidence: number,
  bands: { answer: number; miss: number } = { answer: CONFIDENCE_ANSWER, miss: CONFIDENCE_MISS },
): ConfidenceBand {
  if (confidence >= bands.answer) return 'answer';
  if (confidence >= bands.miss) return 'hedge_clarify';
  return 'miss';
}

/** A candidate carrying a fact on a named slot, for §05.10 conflict detection. */
export interface ConflictCandidate {
  id: string;
  /** ISO-8601 capture time — surfaced so the user can resolve the conflict. */
  timestamp: string;
  /** The fact slot (e.g. `dosage`) the candidate makes a claim about. */
  slot: string;
  /** The claimed value on that slot (e.g. `5mg`). */
  value: string;
}

/** A detected conflict: the disputed slot and every candidate that disagrees on it. */
export interface ConflictResult {
  slot: string;
  candidates: ConflictCandidate[];
}

/**
 * Detect a §05.10 conflict: top candidates that carry CONTRADICTORY facts on the
 * SAME slot (e.g. "5mg" in one memory, "10mg" in another). Returns the first
 * disputed slot with all its candidates (so the caller can surface BOTH with
 * timestamps and a conflict flag — the user, not the system, resolves it), or
 * `null` when candidates agree or address different slots. Never picks a winner.
 */
export function detectConflict(candidates: readonly ConflictCandidate[]): ConflictResult | null {
  const bySlot = new Map<string, ConflictCandidate[]>();
  const order: string[] = [];
  for (const c of candidates) {
    if (!bySlot.has(c.slot)) {
      bySlot.set(c.slot, []);
      order.push(c.slot);
    }
    bySlot.get(c.slot)!.push(c);
  }

  for (const slot of order) {
    const group = bySlot.get(slot)!;
    const distinctValues = new Set(group.map((c) => c.value));
    if (group.length >= 2 && distinctValues.size >= 2) {
      return { slot, candidates: group };
    }
  }
  return null;
}

/** The full §05.6 assessment: a confidence value, its band, and any §05.10 conflict. */
export interface ConfidenceAssessment {
  confidence: number;
  band: ConfidenceBand;
  conflict?: ConflictResult;
}

/**
 * Assess confidence from the signals and, when `candidates` are supplied, fold in
 * §05.10 conflict detection. A conflict is reported ALONGSIDE the band (an
 * answer-band result on contradictory candidates still surfaces both) — the band
 * decides how to phrase, the conflict decides that both must be shown.
 */
export function assessConfidence(
  signals: ConfidenceSignals,
  candidates?: readonly ConflictCandidate[],
): ConfidenceAssessment {
  const confidence = computeConfidence(signals);
  const conflict = candidates ? detectConflict(candidates) : null;
  return conflict ? { confidence, band: bandFor(confidence), conflict } : { confidence, band: bandFor(confidence) };
}
