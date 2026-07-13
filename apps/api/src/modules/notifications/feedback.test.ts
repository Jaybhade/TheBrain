import { describe, expect, it } from 'vitest';
import {
  DISMISSED_SALIENCE_DELTA,
  ENGAGED_SALIENCE_DELTA,
  MULTIPLIER_MAX,
  MULTIPLIER_MIN,
  MUTE_DISMISSAL_THRESHOLD,
  SNOOZED_SALIENCE_DELTA,
  type TopicFeedbackState,
  applySalienceDelta,
  reduceTopicFeedback,
} from './feedback.js';

/**
 * Hermetic tests for the §07 notification feedback loop (#120, ADR-0004): a
 * delivery outcome moves the memory's salience (engaged +0.15 / dismissed −0.18,
 * clamped) and the topic's multiplier (clamped 0.4–1.6), and three dismissals on
 * a topic propose a mute. Pure reducer — no DB/network.
 */

describe('constants (ADR-0004 §07)', () => {
  it('match the spec', () => {
    expect(ENGAGED_SALIENCE_DELTA).toBeCloseTo(0.15, 10);
    expect(DISMISSED_SALIENCE_DELTA).toBeCloseTo(-0.18, 10);
    expect(MULTIPLIER_MIN).toBe(0.4);
    expect(MULTIPLIER_MAX).toBe(1.6);
    expect(MUTE_DISMISSAL_THRESHOLD).toBe(3);
    // §07.7 (#300): a snooze is a small positive signal, weaker than a full engage.
    expect(SNOOZED_SALIENCE_DELTA).toBeGreaterThan(0);
    expect(SNOOZED_SALIENCE_DELTA).toBeLessThan(ENGAGED_SALIENCE_DELTA);
  });
});

describe('applySalienceDelta', () => {
  // AC1: an engaged/dismissed signal moves salience by the specified delta.
  it('engaged raises salience by 0.15, dismissed lowers it by 0.18', () => {
    expect(applySalienceDelta(0.5, 'engaged')).toBeCloseTo(0.65, 10);
    expect(applySalienceDelta(0.5, 'dismissed')).toBeCloseTo(0.32, 10);
  });

  it('clamps to [0, 1]', () => {
    expect(applySalienceDelta(0.95, 'engaged')).toBe(1); // 1.1 → 1
    expect(applySalienceDelta(0.1, 'dismissed')).toBe(0); // -0.08 → 0
  });
});

describe('reduceTopicFeedback', () => {
  const fresh: TopicFeedbackState = { multiplier: 1, dismissalCount: 0, muted: false };

  it('engagement raises the multiplier and clears the dismissal streak', () => {
    const dismissedTwice: TopicFeedbackState = { multiplier: 0.7, dismissalCount: 2, muted: false };
    const { state, proposeMute } = reduceTopicFeedback(dismissedTwice, 'engaged');
    expect(state.multiplier).toBeCloseTo(0.85, 10); // 0.7 + 0.15
    expect(state.dismissalCount).toBe(0); // engagement resets the streak
    expect(proposeMute).toBe(false);
  });

  it('dismissal lowers the multiplier and increments the streak', () => {
    const { state, proposeMute } = reduceTopicFeedback(fresh, 'dismissed');
    expect(state.multiplier).toBeCloseTo(0.82, 10); // 1 - 0.18
    expect(state.dismissalCount).toBe(1);
    expect(proposeMute).toBe(false);
  });

  it('clamps the multiplier to [0.4, 1.6]', () => {
    let s: TopicFeedbackState = { multiplier: 1.55, dismissalCount: 0, muted: false };
    s = reduceTopicFeedback(s, 'engaged').state; // 1.7 → 1.6
    expect(s.multiplier).toBe(1.6);
    let d: TopicFeedbackState = { multiplier: 0.5, dismissalCount: 0, muted: false };
    d = reduceTopicFeedback(d, 'dismissed').state; // 0.32 → 0.4
    expect(d.multiplier).toBe(0.4);
  });

  // AC2: 3 dismissals on a topic proposes a mute.
  it('proposes a mute on the third consecutive dismissal', () => {
    let s = fresh;
    const proposals: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      const r = reduceTopicFeedback(s, 'dismissed');
      s = r.state;
      proposals.push(r.proposeMute);
    }
    expect(proposals).toEqual([false, false, true]); // only the 3rd proposes
    expect(s.dismissalCount).toBe(3);
  });

  it('does not re-propose once already muted', () => {
    const muted: TopicFeedbackState = { multiplier: 0.4, dismissalCount: 3, muted: true };
    expect(reduceTopicFeedback(muted, 'dismissed').proposeMute).toBe(false);
  });

  // AC3 (#300): a snooze is neutral for the streak — never increments, never mutes.
  it('snooze raises the multiplier but leaves the dismissal streak untouched', () => {
    const dismissedTwice: TopicFeedbackState = { multiplier: 0.7, dismissalCount: 2, muted: false };
    const { state, proposeMute } = reduceTopicFeedback(dismissedTwice, 'snoozed');
    expect(state.multiplier).toBeCloseTo(0.75, 10); // 0.7 + 0.05
    expect(state.dismissalCount).toBe(2); // unchanged — neither grows nor resets
    expect(proposeMute).toBe(false);
  });

  it('a snooze at the mute threshold never proposes a mute', () => {
    const atThreshold: TopicFeedbackState = { multiplier: 0.5, dismissalCount: 2, muted: false };
    // A dismissal here WOULD propose a mute; a snooze must not.
    expect(reduceTopicFeedback(atThreshold, 'snoozed').proposeMute).toBe(false);
    expect(reduceTopicFeedback(atThreshold, 'snoozed').state.dismissalCount).toBe(2);
  });

  it('applySalienceDelta raises salience by the small snooze delta', () => {
    expect(applySalienceDelta(0.5, 'snoozed')).toBeCloseTo(0.55, 10);
  });
});
