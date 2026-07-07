import { describe, expect, it } from 'vitest';
import {
  INSIGHT_THRESHOLD,
  SENSITIVE_INSIGHT_THRESHOLD,
  insightDeliveryKey,
  insightHash,
  isColdPushEligible,
  isSensitive,
  netScore,
  scoreEmotionalPattern,
  scoreNeglectedIntent,
  scoreRecurringTheme,
  survives,
} from './insight-mining.js';

/**
 * Hermetic tests for the §08.8 J6 scoring + gating (#202). Survivors clear
 * `usefulness − cost ≥ threshold`; the sensitive class (emotional) clears a HIGHER
 * bar and is never cold-pushed. Pure; no DB/model.
 */

describe('sensitivity + routing invariants', () => {
  it('emotional is sensitive and NEVER cold-push-eligible', () => {
    expect(isSensitive('emotional_pattern')).toBe(true);
    expect(isColdPushEligible('emotional_pattern')).toBe(false);
  });
  it('non-sensitive kinds are cold-push-eligible in principle', () => {
    expect(isSensitive('neglected_intent')).toBe(false);
    expect(isColdPushEligible('recurring_theme')).toBe(true);
  });
  it('the sensitive bar is strictly higher than the base bar', () => {
    expect(SENSITIVE_INSIGHT_THRESHOLD).toBeGreaterThan(INSIGHT_THRESHOLD);
  });
});

describe('survives (the surfacing gate)', () => {
  it('a salient neglected intent surfaces; a low-salience one is suppressed', () => {
    expect(survives('neglected_intent', scoreNeglectedIntent(0.8))).toBe(true); // 0.9 − 0.1 = 0.8
    expect(survives('neglected_intent', scoreNeglectedIntent(0.0))).toBe(false); // 0.5 − 0.1 = 0.4 < 0.5
  });

  it('an intense emotional pattern clears the higher bar; a mild one does not', () => {
    expect(survives('emotional_pattern', scoreEmotionalPattern(0.9))).toBe(true); // 0.96 − 0.2 = 0.76 ≥ 0.7
    expect(survives('emotional_pattern', scoreEmotionalPattern(0.3))).toBe(false); // 0.72 − 0.2 = 0.52 < 0.7
  });

  it('a frequently recurring theme surfaces', () => {
    expect(survives('recurring_theme', scoreRecurringTheme(5))).toBe(true); // min(1,0.9) − 0.2 = 0.7 ≥ 0.5
    expect(netScore(scoreRecurringTheme(3))).toBeCloseTo(0.5, 5); // exactly at the bar
  });
});

describe('idempotent delivery key', () => {
  it('is insight:<hash>:<night> and stable for the same insight', () => {
    const hash = insightHash('neglected_intent', 'mem-123');
    expect(insightHash('neglected_intent', 'mem-123')).toBe(hash); // deterministic
    expect(insightDeliveryKey(hash, '2026-07-07')).toBe(`insight:${hash}:2026-07-07`);
  });
  it('differs by kind and by subject', () => {
    expect(insightHash('recurring_theme', 'x')).not.toBe(insightHash('emotional_pattern', 'x'));
    expect(insightHash('recurring_theme', 'x')).not.toBe(insightHash('recurring_theme', 'y'));
  });
});
