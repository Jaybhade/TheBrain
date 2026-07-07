import { describe, expect, it } from 'vitest';
import { FakeLlmProvider } from './fake.provider.js';
import { parseSegmentResponse } from './provider.js';

/**
 * Multi-object split (#102, §04.5) — the deterministic fake segmenter + the
 * shared defensive parser. Pure, hermetic (no DB, no network): proves the fake
 * splits a multi-memory sentence and preserves the single-object (N=1) case, and
 * that the parser always yields ≥1 object.
 */
describe('FakeLlmProvider.segment (#102)', () => {
  const fake = new FakeLlmProvider();

  it('AC1: splits "call the dentist Friday and Priya is allergic to peanuts" into two objects', async () => {
    const objects = await fake.segment('Call the dentist Friday and Priya is allergic to peanuts');
    expect(objects).toHaveLength(2);
    expect(objects[0]!.toLowerCase()).toContain('dentist');
    expect(objects[1]!.toLowerCase()).toContain('peanuts');
    // Order is preserved (§04.5) — the dentist clause appears first in the note.
    expect(objects[0]!.toLowerCase()).not.toContain('peanuts');
  });

  it('splits on sentence terminators too', async () => {
    const objects = await fake.segment('Met Sarah at the meetup. She is starting a company.');
    expect(objects.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps a single-memory note as ONE object (N=1)', async () => {
    expect(await fake.segment('met Priya at the cafe')).toEqual(['met Priya at the cafe']);
  });

  it('does NOT split a coordination that is not two independent memories', async () => {
    // Neither side carries a memory-ish verb, so "bread and butter" stays one object.
    expect(await fake.segment('bread and butter')).toEqual(['bread and butter']);
  });

  it('returns [] for empty/whitespace input', async () => {
    expect(await fake.segment('   ')).toEqual([]);
  });

  it('is deterministic: the same note yields the same ordered pieces (AC2 basis)', async () => {
    const note = 'Call the dentist Friday and Priya is allergic to peanuts';
    expect(await fake.segment(note)).toEqual(await fake.segment(note));
  });
});

describe('parseSegmentResponse (#102 — always ≥1 object)', () => {
  it('parses a well-formed {objects:[...]} reply, trimmed + deduped in order', () => {
    expect(parseSegmentResponse('{"objects":["a"," b ","a","c"]}', 'raw')).toEqual(['a', 'b', 'c']);
  });

  it('falls back to [fallbackText] on a malformed reply', () => {
    expect(parseSegmentResponse('not json', 'the raw note')).toEqual(['the raw note']);
  });

  it('falls back to [fallbackText] on an empty objects list', () => {
    expect(parseSegmentResponse('{"objects":[]}', 'the raw note')).toEqual(['the raw note']);
  });

  it('returns [] only when even the fallback is empty', () => {
    expect(parseSegmentResponse('garbage', '   ')).toEqual([]);
  });
});
