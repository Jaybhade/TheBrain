/**
 * Notification feedback loop (#120, ADR-0004 §07) — the learning half of the
 * policy. Every delivery outcome is a training signal: an ENGAGED surfacing was
 * worth the interruption, a DISMISSED one was not. We turn that into two effects:
 *
 *   1. the surfaced memory's `salience` moves by a fixed delta (engaged +0.15,
 *      dismissed −0.18, clamped [0, 1]) — so what you act on stays important and
 *      what you ignore fades (this closes onto the §06 heat/tiering);
 *   2. the memory's TOPIC(s) accrue a `multiplier` (clamped 0.4–1.6) that feeds
 *      the triage scorer (#115) — so a topic you keep dismissing is progressively
 *      demoted before it even reaches you, and three dismissals PROPOSE a mute.
 *
 * This module owns the pure, deterministic reducer; the service side
 * ({@link recordNotificationOutcome}) applies it to the DB. No clock/DB/network here.
 */

/** A delivery outcome fed back from the client (push action) or admin feed. */
export type FeedbackOutcome = 'engaged' | 'dismissed';

/** Salience deltas (ADR-0004 §07). Asymmetric: a dismissal costs more than an engage earns. */
export const ENGAGED_SALIENCE_DELTA = 0.15;
export const DISMISSED_SALIENCE_DELTA = -0.18;

/** The per-topic triage multiplier is clamped to this band (ADR-0004 §07). */
export const MULTIPLIER_MIN = 0.4;
export const MULTIPLIER_MAX = 1.6;

/** Consecutive dismissals on one topic that trigger a mute proposal (ADR-0004 §07). */
export const MUTE_DISMISSAL_THRESHOLD = 3;

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** The salience delta for an outcome. */
export function salienceDelta(outcome: FeedbackOutcome): number {
  return outcome === 'engaged' ? ENGAGED_SALIENCE_DELTA : DISMISSED_SALIENCE_DELTA;
}

/** Apply an outcome's salience delta to `salience`, clamped to [0, 1]. */
export function applySalienceDelta(salience: number, outcome: FeedbackOutcome): number {
  return clamp(salience + salienceDelta(outcome), 0, 1);
}

/** A topic's accrued feedback: its triage multiplier, dismissal streak, and mute flag. */
export interface TopicFeedbackState {
  /** Triage multiplier in [0.4, 1.6] — >1 favours the topic, <1 demotes it. */
  multiplier: number;
  /** Consecutive dismissals since the last engagement — drives the mute proposal. */
  dismissalCount: number;
  /** Whether the user has accepted a mute proposal for this topic. */
  muted: boolean;
}

/** The neutral starting state for a topic with no feedback yet. */
export const INITIAL_TOPIC_FEEDBACK: TopicFeedbackState = {
  multiplier: 1,
  dismissalCount: 0,
  muted: false,
};

/**
 * Fold one outcome into a topic's feedback state (pure). ENGAGED nudges the
 * multiplier up and RESETS the dismissal streak (a single act of interest breaks
 * a run of dismissals). DISMISSED nudges the multiplier down and increments the
 * streak; when the streak reaches {@link MUTE_DISMISSAL_THRESHOLD} and the topic
 * isn't already muted, we PROPOSE a mute (the user, not the system, confirms it).
 * The multiplier is clamped to [0.4, 1.6]. Returns the next state + whether to
 * propose a mute this step.
 */
export function reduceTopicFeedback(
  state: TopicFeedbackState,
  outcome: FeedbackOutcome,
): { state: TopicFeedbackState; proposeMute: boolean } {
  const multiplier = clamp(state.multiplier + salienceDelta(outcome), MULTIPLIER_MIN, MULTIPLIER_MAX);

  if (outcome === 'engaged') {
    return { state: { ...state, multiplier, dismissalCount: 0 }, proposeMute: false };
  }

  const dismissalCount = state.dismissalCount + 1;
  const proposeMute = !state.muted && dismissalCount >= MUTE_DISMISSAL_THRESHOLD;
  return { state: { ...state, multiplier, dismissalCount }, proposeMute };
}
