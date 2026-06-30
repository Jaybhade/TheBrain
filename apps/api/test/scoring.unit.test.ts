import { describe, expect, it } from 'vitest';
import type { Entity } from '@thebrain/types';
import { resolveTtl, scoreMemory, suggestTtl } from '../src/modules/memory/scoring.js';

/**
 * Pure unit tests for the encoder scoring stage (#99). The scorer is in-process
 * and deterministic, so these need no DB and no providers — they assert the
 * derivation is signal-driven and stable. See `encode-score.integration.test.ts`
 * for the hermetic end-to-end (criterion 3) version through `runEncode`.
 */

const entity = (text: string, role: Entity['role']): Entity => ({
  key: text.toLowerCase(),
  text,
  role,
  resolved: false,
});

describe('scoreMemory (#99)', () => {
  it('is deterministic: the same input yields identical scores', () => {
    const input = {
      text: 'Met Priya at Blue Bottle on Friday',
      entities: [entity('Priya', 'person'), entity('Blue Bottle', 'place')],
      tags: ['priya', 'blue', 'bottle'],
    };
    expect(scoreMemory(input)).toEqual(scoreMemory(input));
  });

  it('every output stays within [0, 1]', () => {
    const { salience, confidence } = scoreMemory({
      text: 'URGENT!!! I LOVE this AMAZING important critical deadline thing!!!',
      entities: [entity('A', 'person'), entity('B', 'person'), entity('C', 'place')],
      tags: ['urgent', 'love', 'amazing', 'important', 'critical', 'deadline'],
    });
    expect(salience).toBeGreaterThanOrEqual(0);
    expect(salience).toBeLessThanOrEqual(1);
    expect(confidence).toBeGreaterThanOrEqual(0);
    expect(confidence).toBeLessThanOrEqual(1);
  });

  it('criterion 1: an important, entity-rich capture scores higher salience than a trivial one', () => {
    const important = scoreMemory({
      text: 'IMPORTANT: must remember Priya is allergic to peanuts — critical for the trip!',
      entities: [entity('Priya', 'person')],
      tags: ['important', 'priya', 'allergic', 'peanuts', 'critical', 'trip'],
    });
    const trivial = scoreMemory({ text: 'ok', entities: [], tags: [] });

    expect(important.salience).toBeGreaterThan(trivial.salience);
    // Neither is stuck at the old 0.6 stub.
    expect(important.salience).not.toBe(0.6);
    expect(trivial.salience).not.toBe(0.6);
  });

  it('criterion 2: an ambiguous capture scores lower confidence than a clear one', () => {
    const clear = scoreMemory({
      text: 'Met Priya at Blue Bottle on Friday to plan the trip',
      entities: [entity('Priya', 'person'), entity('Blue Bottle', 'place'), entity('Friday', 'time')],
      tags: ['priya', 'blue', 'bottle', 'friday', 'plan', 'trip'],
    });
    const ambiguous = scoreMemory({ text: '???', entities: [], tags: [] });

    expect(ambiguous.confidence).toBeLessThan(clear.confidence);
    // And not stuck at the old 0.7 stub.
    expect(clear.confidence).not.toBe(0.7);
    expect(ambiguous.confidence).not.toBe(0.7);
  });

  it('suggests no TTL for a high-salience memory and a finite one for a trivial capture', () => {
    expect(suggestTtl(0.9)).toBeNull();
    expect(suggestTtl(0.1)).toBe('P7D');
    const trivial = scoreMemory({ text: 'meh', entities: [], tags: [] });
    expect(trivial.suggestedTtl).not.toBeNull();
  });
});

describe('resolveTtl (#99)', () => {
  const base = new Date('2026-07-01T00:00:00.000Z');

  it('returns null for a null duration (never expire)', () => {
    expect(resolveTtl(null, base)).toBeNull();
  });

  it('resolves a day/week duration onto an absolute time off the base', () => {
    expect(resolveTtl('P7D', base)?.toISOString()).toBe('2026-07-08T00:00:00.000Z');
    expect(resolveTtl('P30D', base)?.toISOString()).toBe('2026-07-31T00:00:00.000Z');
  });

  it('fails safe (null) on an unparseable duration', () => {
    expect(resolveTtl('not-a-duration', base)).toBeNull();
  });
});
