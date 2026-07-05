import { describe, expect, it } from 'vitest';
import {
  CONFIDENCE_ANSWER,
  CONFIDENCE_MISS,
  type ConflictCandidate,
  assessConfidence,
  bandFor,
  computeConfidence,
  detectConflict,
  retrievalAgreement,
} from './confidence.js';

/**
 * Hermetic tests for the §05.6 confidence bands (#145): confidence from three
 * signals — retrieval agreement, reranker margin, coverage — gating
 * answer (≥0.75) / hedge-or-clarify (0.45–0.75) / honest miss (<0.45), plus the
 * §05.10 conflict edge case (surface both, timestamped, flagged).
 */

describe('bands', () => {
  it('uses the §05.6 thresholds', () => {
    expect(CONFIDENCE_ANSWER).toBe(0.75);
    expect(CONFIDENCE_MISS).toBe(0.45);
  });

  it('maps confidence to the three bands at the boundaries', () => {
    expect(bandFor(0.9)).toBe('answer');
    expect(bandFor(0.75)).toBe('answer');
    expect(bandFor(0.6)).toBe('hedge_clarify');
    expect(bandFor(0.45)).toBe('hedge_clarify');
    expect(bandFor(0.44)).toBe('miss');
    expect(bandFor(0)).toBe('miss');
  });
});

describe('retrievalAgreement', () => {
  it('is the fraction of opened doorway lists that contain the top hit', () => {
    const lists = [['m-1', 'm-2'], ['m-1', 'm-9'], ['m-7']]; // m-1 in 2 of 3
    expect(retrievalAgreement('m-1', lists)).toBeCloseTo(2 / 3, 10);
  });

  it('a top hit alone in one of several lists scores low; in all lists scores 1', () => {
    expect(retrievalAgreement('m-1', [['m-1'], ['m-2'], ['m-3']])).toBeCloseTo(1 / 3, 10);
    expect(retrievalAgreement('m-1', [['m-1'], ['m-1'], ['m-1']])).toBe(1);
  });

  it('a single opened doorway cannot disagree with itself → 1', () => {
    expect(retrievalAgreement('m-1', [['m-1', 'm-2']])).toBe(1);
  });
});

describe('computeConfidence', () => {
  // AC: a strong multi-list match scores ≥0.75 (answers).
  it('a strong multi-list, high-margin, well-covered hit scores in the answer band', () => {
    const conf = computeConfidence({ agreement: 1, margin: 0.8, coverage: 0.95 });
    expect(conf).toBeGreaterThanOrEqual(CONFIDENCE_ANSWER);
    expect(bandFor(conf)).toBe('answer');
  });

  // AC: a thin single-list match scores <0.45 (honest miss).
  it('a thin single-list, flat-margin, weakly-covered hit scores in the miss band', () => {
    const conf = computeConfidence({ agreement: 1 / 3, margin: 0.1, coverage: 0.4 });
    expect(conf).toBeLessThan(CONFIDENCE_MISS);
    expect(bandFor(conf)).toBe('miss');
  });

  it('is monotonic in each signal and clamped to [0,1]', () => {
    const base = { agreement: 0.5, margin: 0.5, coverage: 0.5 };
    expect(computeConfidence({ ...base, agreement: 0.9 })).toBeGreaterThan(computeConfidence(base));
    expect(computeConfidence({ ...base, margin: 0.9 })).toBeGreaterThan(computeConfidence(base));
    expect(computeConfidence({ ...base, coverage: 0.9 })).toBeGreaterThan(computeConfidence(base));
    expect(computeConfidence({ agreement: 2, margin: 2, coverage: 2 })).toBe(1);
    expect(computeConfidence({ agreement: -1, margin: -1, coverage: -1 })).toBe(0);
  });

  it('zero coverage floors confidence to a miss regardless of the other signals', () => {
    const conf = computeConfidence({ agreement: 1, margin: 1, coverage: 0 });
    expect(conf).toBe(0);
    expect(bandFor(conf)).toBe('miss');
  });
});

describe('detectConflict (§05.10 — contradictory candidates)', () => {
  const contradictory: ConflictCandidate[] = [
    { id: 'm-4471', timestamp: '2026-05-02T09:00:00.000Z', slot: 'dosage', value: '5mg' },
    { id: 'm-3902', timestamp: '2026-04-08T09:00:00.000Z', slot: 'dosage', value: '10mg' },
  ];

  // AC: two contradictory candidates are surfaced both, timestamped, flagged.
  it('flags two candidates that disagree on the same slot, keeping both + timestamps', () => {
    const conflict = detectConflict(contradictory);
    expect(conflict).not.toBeNull();
    expect(conflict!.slot).toBe('dosage');
    expect(conflict!.candidates).toHaveLength(2);
    expect(conflict!.candidates.map((c) => c.id)).toEqual(['m-4471', 'm-3902']);
    expect(conflict!.candidates.map((c) => c.value)).toEqual(['5mg', '10mg']);
    // Every surfaced candidate carries its timestamp so the user can resolve it.
    expect(conflict!.candidates.every((c) => typeof c.timestamp === 'string' && c.timestamp)).toBe(true);
  });

  it('does not flag agreement (same slot, same value) or unrelated slots', () => {
    expect(
      detectConflict([
        { id: 'a', timestamp: 't1', slot: 'dosage', value: '5mg' },
        { id: 'b', timestamp: 't2', slot: 'dosage', value: '5mg' },
      ]),
    ).toBeNull();
    expect(
      detectConflict([
        { id: 'a', timestamp: 't1', slot: 'dosage', value: '5mg' },
        { id: 'b', timestamp: 't2', slot: 'pharmacy', value: 'CVS' },
      ]),
    ).toBeNull();
  });
});

describe('assessConfidence (band + optional conflict)', () => {
  it('returns confidence + band, and attaches a conflict when candidates contradict', () => {
    const out = assessConfidence(
      { agreement: 1, margin: 0.7, coverage: 0.9 },
      [
        { id: 'm-4471', timestamp: '2026-05-02T09:00:00.000Z', slot: 'dosage', value: '5mg' },
        { id: 'm-3902', timestamp: '2026-04-08T09:00:00.000Z', slot: 'dosage', value: '10mg' },
      ],
    );
    expect(out.band).toBe('answer');
    expect(out.confidence).toBeGreaterThanOrEqual(CONFIDENCE_ANSWER);
    expect(out.conflict?.slot).toBe('dosage');
    expect(out.conflict?.candidates).toHaveLength(2);
  });

  it('omits conflict when candidates agree or none are given', () => {
    expect(assessConfidence({ agreement: 1, margin: 0.7, coverage: 0.9 }).conflict).toBeUndefined();
  });
});
