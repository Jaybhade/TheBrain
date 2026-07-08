import { describe, expect, it } from 'vitest';
import { childObjectId, uuid5, uuidv7 } from './ids.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('uuidv7 (#102, ADR-0001 §3)', () => {
  it('mints a well-formed v7 UUID (version nibble 7, RFC-4122 variant)', () => {
    const id = uuidv7(new Date('2026-07-08T12:00:00.000Z'));
    expect(id).toMatch(UUID_RE);
    // Version nibble is the first char of the 3rd group.
    expect(id[14]).toBe('7');
    // Variant: first char of the 4th group is one of 8,9,a,b.
    expect(['8', '9', 'a', 'b']).toContain(id[19]);
  });

  it('encodes the injected timestamp in the leading 48 bits (time-ordered)', () => {
    // §2.6: the timestamp is a pure function of the injected `now`.
    const earlier = uuidv7(new Date('2026-01-01T00:00:00.000Z'));
    const later = uuidv7(new Date('2026-07-08T12:00:00.000Z'));
    // The first 48 bits (first 12 hex chars, minus hyphen) sort by time.
    const prefix = (id: string) => id.replace(/-/g, '').slice(0, 12);
    expect(prefix(earlier) < prefix(later)).toBe(true);
  });

  it('is unique across calls even with the same clock (random low bits)', () => {
    const now = new Date('2026-07-08T12:00:00.000Z');
    expect(uuidv7(now)).not.toBe(uuidv7(now));
  });
});

describe('uuid5 / childObjectId (#102, ADR-0001 §3 — object-level dedup)', () => {
  const parent = uuidv7(new Date('2026-07-08T12:00:00.000Z'));

  it('is deterministic: same (parent, index) → same id', () => {
    expect(uuid5(parent, '0')).toBe(uuid5(parent, '0'));
    expect(childObjectId(parent, 3)).toBe(childObjectId(parent, 3));
  });

  it('is well-formed and is a v5 UUID (version nibble 5)', () => {
    const id = childObjectId(parent, 1);
    expect(id).toMatch(UUID_RE);
    expect(id[14]).toBe('5');
    expect(['8', '9', 'a', 'b']).toContain(id[19]);
  });

  it('distinguishes sibling indices under the same parent', () => {
    const ids = [0, 1, 2, 3].map((n) => childObjectId(parent, n));
    expect(new Set(ids).size).toBe(4);
  });

  it('distinguishes the same index under different parents', () => {
    const other = uuidv7(new Date('2026-07-08T12:00:00.000Z'));
    expect(childObjectId(parent, 0)).not.toBe(childObjectId(other, 0));
  });

  it('childObjectId(parent, 0) is the wrapper over uuid5(parent, "0")', () => {
    expect(childObjectId(parent, 0)).toBe(uuid5(parent, '0'));
  });
});
