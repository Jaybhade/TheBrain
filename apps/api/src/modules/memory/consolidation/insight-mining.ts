import { createHash } from 'node:crypto';

/**
 * J6 insight mining (§08.8, ADR-0008) — the pure scoring + gating math. J6 mines
 * the corpus for surface-worthy patterns (recurring themes, neglected prospective
 * intents, emotional patterns), scores each `usefulness − cost_of_surfacing`, and
 * only survivors are handed to the notification policy (§07). The bar is "would
 * the user feel SERVED or SURVEILLED?" — sensitive classes (emotional) carry a
 * higher threshold AND are never cold-pushed (digest-only), per ADR-0008.
 *
 * This module owns only the deterministic decision; the bounded corpus queries +
 * the model phrasing + the notification persistence are the J6 job that consumes it.
 */

/** The three miners (§08.8). Emotional is the sensitive class. */
export type InsightKind = 'recurring_theme' | 'neglected_intent' | 'emotional_pattern';

/** Sensitive kinds: higher bar, NEVER cold-pushed — a wrong emotional ping feels invasive. */
export const SENSITIVE_INSIGHT_KINDS: ReadonlySet<InsightKind> = new Set<InsightKind>(['emotional_pattern']);

/**
 * Conservative surfacing bar (§08.8: "start conservative"). A candidate surfaces
 * only when `usefulness − cost ≥ threshold`. Sensitive kinds clear a HIGHER bar —
 * the extra margin is the "served vs surveilled" guard. Tuned down later from the
 * §07 feedback loop (#120); read from here, don't hard-code the numbers elsewhere.
 */
export const INSIGHT_THRESHOLD = 0.5;
export const SENSITIVE_INSIGHT_THRESHOLD = 0.7;

/** Is this a sensitive insight class (emotional)? */
export function isSensitive(kind: InsightKind): boolean {
  return SENSITIVE_INSIGHT_KINDS.has(kind);
}

/** The surfacing threshold for a kind — higher for sensitive classes. */
export function thresholdFor(kind: InsightKind): number {
  return isSensitive(kind) ? SENSITIVE_INSIGHT_THRESHOLD : INSIGHT_THRESHOLD;
}

/**
 * Whether a kind may EVER be cold-pushed (an interrupt). Sensitive kinds never
 * are — they are digest-only regardless of score (§08.8). Non-sensitive kinds are
 * still digest-only in Phase 1 (the proactive-push path is gated on triage #115);
 * this predicate encodes the permanent invariant, not the Phase-1 routing.
 */
export function isColdPushEligible(kind: InsightKind): boolean {
  return !isSensitive(kind);
}

/** A candidate's usefulness and cost-of-surfacing, each in [0, 1]. */
export interface InsightScore {
  usefulness: number;
  cost: number;
}

/** Net surfacing score: usefulness minus the cost of surfacing. */
export function netScore(score: InsightScore): number {
  return score.usefulness - score.cost;
}

/** Does a candidate of `kind` clear its (sensitivity-adjusted) surfacing bar? */
export function survives(kind: InsightKind, score: InsightScore): boolean {
  return netScore(score) >= thresholdFor(kind);
}

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

/**
 * Score a neglected prospective intent (§08.8): a commitment past its soft
 * deadline that was never acted on. Highly useful to resurface (a dropped ball),
 * low cost (actionable, not sensitive). More salient intents score higher.
 */
export function scoreNeglectedIntent(salience: number): InsightScore {
  return { usefulness: 0.5 + 0.5 * clamp01(salience), cost: 0.1 };
}

/**
 * Score a recurring theme (§08.8): a tag/entity seen `count` times over the
 * lookback. Usefulness grows with repetition (a genuine pattern), saturating at 1;
 * modest cost (a "you keep coming back to X" nudge).
 */
export function scoreRecurringTheme(count: number): InsightScore {
  return { usefulness: Math.min(1, 0.4 + 0.1 * count), cost: 0.2 };
}

/**
 * Score an emotional pattern (§08.8): a cluster of emotional memories sharing a
 * topic, at intensity `arousal`. Usefulness grows with intensity, but this is the
 * SENSITIVE class — the real guard is the higher {@link SENSITIVE_INSIGHT_THRESHOLD}
 * plus digest-only routing, so a weak/ambient mood never surfaces.
 */
export function scoreEmotionalPattern(arousal: number): InsightScore {
  return { usefulness: 0.6 + 0.4 * clamp01(arousal), cost: 0.2 };
}

/**
 * The idempotent delivery key for an insight (§08.8): `insight:<hash>:<night>`.
 * Keyed on the night so a re-run of the SAME night collapses to one row (ON
 * CONFLICT DO NOTHING), while a genuinely new night can re-surface a persistent
 * pattern. `hash` identifies the specific insight (kind + subject).
 */
export function insightDeliveryKey(hash: string, night: string): string {
  return `insight:${hash}:${night}`;
}

/** A stable short hash identifying an insight by its kind + subject key. */
export function insightHash(kind: InsightKind, subjectKey: string): string {
  return createHash('sha256').update(`${kind}:${subjectKey}`).digest('hex').slice(0, 16);
}
