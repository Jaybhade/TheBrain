import type { NotificationClass } from '@thebrain/types';

/**
 * Notification triage scorer + class gate (#115, ADR-0004 §07). The single most
 * important anti-spam lever: a proactive surfacing is only as welcome as it is
 * relevant, so every candidate notification is scored and gated into one of four
 * classes BEFORE it reaches the delivery pipeline (quiet-hours #116 → token-bucket
 * #117 → digest #118):
 *
 *   score = urgency(fire_at, lead) × (salience × feedback_multiplier)   [× 1.25 on context match]
 *   ≥ 0.85 INTERRUPT · ≥ 0.55 TIMELY · ≥ 0.25 DIGEST · else SILENT
 *
 * Pure and deterministic — no clock, DB, or network. `urgency` is an INPUT here:
 * the deadline-decay ramp (`[7d, 1d, 3h, 30m]`) that computes it is #119; the
 * `feedback_multiplier` (engaged/dismissed → salience delta) is #120. This module
 * owns only the composition + the class boundaries, so each lands independently.
 */

/** ADR-0004 §07 class thresholds. A score AT the boundary takes the higher class. */
export const INTERRUPT_THRESHOLD = 0.85;
export const TIMELY_THRESHOLD = 0.55;
export const DIGEST_THRESHOLD = 0.25;

/** A surfacing that matches the user's current context is boosted ×1.25 (ADR-0004). */
export const CONTEXT_MATCH_BOOST = 1.25;

/** The signals the triage score composes. `urgency`/`salience` are in [0, 1]. */
export interface TriageSignals {
  /** Deadline proximity in [0, 1] — 1 = due now. The ramp that derives it is #119. */
  urgency: number;
  /** The memory's encoder salience in [0, 1] (#74). */
  salience: number;
  /**
   * Learned engagement multiplier (#120): >1 when the user tends to act on this
   * kind of surfacing, <1 when they dismiss it. Defaults to 1 (neutral) until the
   * feedback loop lands.
   */
  feedbackMultiplier?: number;
  /** Whether this surfacing matches the user's current context (applies ×1.25). */
  contextMatch?: boolean;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/**
 * The §07 triage score: `urgency × (salience × feedback_multiplier)`, boosted
 * ×1.25 on a context match, clamped to [0, 1] (the boost can push a strong item
 * over 1). `urgency`/`salience` are clamped to [0, 1] defensively; a missing
 * `feedback_multiplier` is neutral (1).
 */
export function triageScore(signals: TriageSignals): number {
  const urgency = clamp01(signals.urgency);
  const salience = clamp01(signals.salience);
  const feedback = signals.feedbackMultiplier ?? 1;
  const base = urgency * (salience * feedback);
  const boosted = signals.contextMatch ? base * CONTEXT_MATCH_BOOST : base;
  return clamp01(boosted);
}

/**
 * Gate a triage score into its ADR-0004 §07 class. Boundaries are INCLUSIVE at
 * the higher class (`≥`), so exactly 0.85 is INTERRUPT, 0.55 TIMELY, 0.25 DIGEST.
 */
export function classifyScore(score: number): NotificationClass {
  if (score >= INTERRUPT_THRESHOLD) return 'INTERRUPT';
  if (score >= TIMELY_THRESHOLD) return 'TIMELY';
  if (score >= DIGEST_THRESHOLD) return 'DIGEST';
  return 'SILENT';
}

/** Score `signals` and gate into a class — the triage node's public entry point. */
export function triage(signals: TriageSignals): { score: number; class: NotificationClass } {
  const score = triageScore(signals);
  return { score, class: classifyScore(score) };
}
