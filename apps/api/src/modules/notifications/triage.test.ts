import { describe, expect, it } from 'vitest';
import {
  CONTEXT_MATCH_BOOST,
  DIGEST_THRESHOLD,
  INTERRUPT_THRESHOLD,
  TIMELY_THRESHOLD,
  classifyScore,
  triage,
  triageScore,
} from './triage.js';

/**
 * Hermetic tests for the §07 triage scorer + class thresholds (#115, ADR-0004):
 * `score = urgency × (salience × feedback_multiplier)`, context match ×1.25,
 * gated into INTERRUPT ≥0.85 / TIMELY ≥0.55 / DIGEST ≥0.25 / else SILENT.
 */

describe('thresholds', () => {
  it('match the ADR-0004 §07 class boundaries', () => {
    expect(INTERRUPT_THRESHOLD).toBe(0.85);
    expect(TIMELY_THRESHOLD).toBe(0.55);
    expect(DIGEST_THRESHOLD).toBe(0.25);
    expect(CONTEXT_MATCH_BOOST).toBe(1.25);
  });
});

describe('classifyScore (gate)', () => {
  it('gates each band, inclusive at the boundary', () => {
    expect(classifyScore(0.9)).toBe('INTERRUPT');
    expect(classifyScore(0.85)).toBe('INTERRUPT');
    expect(classifyScore(0.8499)).toBe('TIMELY');
    expect(classifyScore(0.55)).toBe('TIMELY');
    expect(classifyScore(0.5499)).toBe('DIGEST');
    expect(classifyScore(0.25)).toBe('DIGEST');
    expect(classifyScore(0.2499)).toBe('SILENT');
    expect(classifyScore(0)).toBe('SILENT');
  });
});

describe('triageScore', () => {
  it('is urgency × (salience × feedback_multiplier)', () => {
    expect(triageScore({ urgency: 0.8, salience: 0.5 })).toBeCloseTo(0.4, 10); // feedback defaults to 1
    expect(triageScore({ urgency: 1, salience: 0.6, feedbackMultiplier: 0.5 })).toBeCloseTo(0.3, 10);
  });

  it('applies the ×1.25 context-match boost', () => {
    const base = triageScore({ urgency: 0.6, salience: 0.6 });
    const boosted = triageScore({ urgency: 0.6, salience: 0.6, contextMatch: true });
    expect(boosted).toBeCloseTo(base * 1.25, 10);
  });

  it('clamps the final score to [0, 1] (the boost can overshoot)', () => {
    // 0.95 × 0.95 × 1.25 = 1.128 → clamped to 1.
    expect(triageScore({ urgency: 0.95, salience: 0.95, contextMatch: true })).toBe(1);
    // Negative/over-range inputs are clamped before scoring.
    expect(triageScore({ urgency: -1, salience: 2 })).toBe(0);
  });

  it('a dismissed item (feedback < 1) scores lower; an engaged one (> 1) higher', () => {
    const neutral = triageScore({ urgency: 0.9, salience: 0.7 });
    expect(triageScore({ urgency: 0.9, salience: 0.7, feedbackMultiplier: 0.6 })).toBeLessThan(neutral);
    expect(triageScore({ urgency: 0.9, salience: 0.7, feedbackMultiplier: 1.3 })).toBeGreaterThan(neutral);
  });
});

describe('triage (score + class)', () => {
  // AC1: a high-salience, near-deadline item is INTERRUPT.
  it('high salience + near deadline → INTERRUPT', () => {
    const { class: cls } = triage({ urgency: 0.95, salience: 0.95 });
    expect(cls).toBe('INTERRUPT');
  });

  // AC1: a low-salience, distant item is SILENT.
  it('low salience + distant deadline → SILENT', () => {
    const { class: cls } = triage({ urgency: 0.1, salience: 0.2 });
    expect(cls).toBe('SILENT'); // 0.02 < 0.25
  });

  it('a context match can lift a borderline DIGEST item into TIMELY', () => {
    const withoutCtx = triage({ urgency: 0.75, salience: 0.6 }); // 0.45 → DIGEST
    const withCtx = triage({ urgency: 0.75, salience: 0.6, contextMatch: true }); // 0.5625 → TIMELY
    expect(withoutCtx.class).toBe('DIGEST');
    expect(withCtx.class).toBe('TIMELY');
  });

  it('returns both the numeric score and the class', () => {
    const out = triage({ urgency: 1, salience: 0.6 });
    expect(out.score).toBeCloseTo(0.6, 10);
    expect(out.class).toBe('TIMELY');
  });
});
