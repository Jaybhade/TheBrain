import { describe, expect, it } from 'vitest';
import { memoryTypeAttrsFor } from '@thebrain/types';
import { FakeLlmProvider } from './fake.provider.js';
import { parseTypeAttrsResponse } from './provider.js';

/**
 * Locks the deterministic fake per-type attribute extractor (#100, §11.7) that
 * the encode pipeline + integration test rely on, plus the defensive parser the
 * real providers share. Every payload the fake returns MUST validate against its
 * type's sub-schema (`memoryTypeAttrsFor`) — that is the invariant this ticket
 * adds. Hermetic: every assertion runs through the FAKE provider / the pure
 * parser, so CI never hits the network.
 */

const fake = new FakeLlmProvider();

/** A payload is valid iff it passes the type's own sub-schema. */
function isValidFor(type: Parameters<typeof memoryTypeAttrsFor>[0], attrs: unknown): boolean {
  return memoryTypeAttrsFor(type).safeParse(attrs).success;
}

describe('FakeLlmProvider.extractTypeAttrs (AC1: one payload per type, all schema-valid)', () => {
  it('episodic → participants (+ location), all schema-valid', async () => {
    const attrs = await fake.extractTypeAttrs('episodic', 'met Priya at Blue Bottle');
    expect(isValidFor('episodic', attrs)).toBe(true);
    expect(attrs).toMatchObject({ participants: ['Priya'], location: 'Blue Bottle' });
  });

  it('semantic → subject / predicate, all schema-valid', async () => {
    const attrs = await fake.extractTypeAttrs('semantic', 'Priya is allergic to peanuts');
    expect(isValidFor('semantic', attrs)).toBe(true);
    // The sub-schema defaults `sourceMemoryIds` to [] on parse — the meaningful
    // fields are the extracted subject/predicate.
    expect(attrs).toMatchObject({ subject: 'Priya', predicate: 'is allergic to peanuts' });
  });

  it('emotional → valence in [-1,1] and arousal in [0,1] (AC2)', async () => {
    const attrs = (await fake.extractTypeAttrs(
      'emotional',
      'felt anxious and scared before the demo',
    )) as { valence: number; arousal: number };
    expect(isValidFor('emotional', attrs)).toBe(true);
    expect(attrs.valence).toBeGreaterThanOrEqual(-1);
    expect(attrs.valence).toBeLessThanOrEqual(1);
    expect(attrs.arousal).toBeGreaterThanOrEqual(0);
    expect(attrs.arousal).toBeLessThanOrEqual(1);
    // "anxious"/"scared" are negative affect → non-positive valence.
    expect(attrs.valence).toBeLessThanOrEqual(0);
  });

  it('procedural → ordered steps (AC2)', async () => {
    const attrs = (await fake.extractTypeAttrs(
      'procedural',
      'deploy runbook: build the image, run the tests, then ship it',
    )) as { steps: string[] };
    expect(isValidFor('procedural', attrs)).toBe(true);
    expect(attrs.steps).toEqual(['build the image', 'run the tests', 'ship it']);
  });

  it('a signal-less note yields only schema defaults — no extracted fields', async () => {
    // Empty text short-circuits to {}; a content-less note yields at most the
    // sub-schema's default array fields (never an invented subject/participant).
    expect(await fake.extractTypeAttrs('episodic', '')).toEqual({});
    const semantic = await fake.extractTypeAttrs('semantic', 'blue');
    expect(isValidFor('semantic', semantic)).toBe(true);
    expect(semantic).not.toHaveProperty('subject');
    expect(semantic).not.toHaveProperty('predicate');
  });
});

describe('parseTypeAttrsResponse (defensive, shared by real providers)', () => {
  it('parses a strict JSON emotional reply', () => {
    const out = parseTypeAttrsResponse('emotional', '{"valence":-0.8,"arousal":0.9}');
    expect(out).toEqual({ valence: -0.8, arousal: 0.9 });
  });

  it('tolerates surrounding prose/fences', () => {
    const out = parseTypeAttrsResponse('semantic', 'Sure:\n```json\n{"subject":"Priya"}\n```');
    expect(out).toMatchObject({ subject: 'Priya' });
  });

  it('drops null optional fields rather than rejecting the whole payload', () => {
    const out = parseTypeAttrsResponse(
      'episodic',
      '{"participants":["Priya"],"location":null,"eventTime":null}',
    );
    expect(out).toMatchObject({ participants: ['Priya'] });
    expect(out).not.toHaveProperty('location');
    expect(out).not.toHaveProperty('eventTime');
  });

  it('degrades an out-of-range emotional payload to {} (schema guard)', () => {
    // valence 5 is outside [-1,1] → the sub-schema rejects it → safe empty payload.
    expect(parseTypeAttrsResponse('emotional', '{"valence":5,"arousal":0.5}')).toEqual({});
  });

  it('degrades garbage to {} rather than throwing', () => {
    expect(parseTypeAttrsResponse('procedural', '¯\\_(ツ)_/¯')).toEqual({});
  });
});
