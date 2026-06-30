import { describe, expect, it } from 'vitest';
import {
  cosineSimilarity,
  isFiller,
  isSelfCancel,
  NEAR_DUP_COSINE_THRESHOLD,
} from '../src/modules/memory/attention-gate.js';

/**
 * Pure unit tests for the encoder attention gate's helpers (#101). The text
 * classifier and cosine helper are in-process and deterministic, so these need
 * no DB and no providers. They pin the keep-when-in-doubt bias: the classifiers
 * fire ONLY on tight command/filler forms and never on a real memory that merely
 * contains a trigger word. See `encode-gate.integration.test.ts` for the
 * hermetic end-to-end versions through `runEncode` (acceptance criteria 1–3).
 */

describe('isSelfCancel (#101)', () => {
  it('matches tight self-cancel commands regardless of casing/punctuation', () => {
    for (const cmd of [
      'scratch that',
      'Scratch that.',
      'SCRATCH THAT!',
      'never mind',
      'nevermind',
      'delete that',
      'ignore that',
      'forget it',
      'forget that',
      'cancel that',
      'undo that',
      'disregard that',
      'scratch that, please',
    ]) {
      expect(isSelfCancel(cmd), cmd).toBe(true);
    }
  });

  it('keeps real memories that merely contain a trigger word (keep-when-in-doubt)', () => {
    for (const text of [
      'scratch that itch on my back tomorrow',
      'remember to delete that old branch after the deploy',
      'I never mind doing the dishes when she cooks',
      'forget the milk? no — buy two cartons',
    ]) {
      expect(isSelfCancel(text), text).toBe(false);
    }
  });
});

describe('isFiller (#101)', () => {
  it('matches pure filler utterances', () => {
    for (const f of ['ok', 'okay', 'um', 'uhh', 'hmm', 'yeah', 'nope', 'test', 'testing']) {
      expect(isFiller(f), f).toBe(true);
    }
  });

  it('keeps a real memory that starts with a filler word', () => {
    expect(isFiller('ok so the meeting moved to 3pm Thursday')).toBe(false);
    expect(isFiller('test the new login flow before Friday')).toBe(false);
  });
});

describe('cosineSimilarity (#101)', () => {
  it('is 1 for identical vectors and ~0 for orthogonal ones', () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 6);
  });

  it('detects a near-duplicate at/above the fold threshold', () => {
    // A vector very close in direction sits above 0.94.
    expect(cosineSimilarity([1, 0.05, 0], [1, 0, 0])).toBeGreaterThanOrEqual(
      NEAR_DUP_COSINE_THRESHOLD,
    );
  });

  it('returns 0 (never folds) for a missing/empty/mismatched vector — keep-when-in-doubt', () => {
    expect(cosineSimilarity(null, [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], null)).toBe(0);
    expect(cosineSimilarity([], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0, 0], [1, 0])).toBe(0);
  });
});
