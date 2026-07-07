import { describe, expect, it } from 'vitest';
import { IMPORT_MAX_ITEMS, importRequestSchema } from '@thebrain/types';
import { contentIdempotencyKey, isValidImportItem } from './import.js';

/** Unit tests for the bulk-import pure helpers + request schema bounds (#63). */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('isValidImportItem', () => {
  it('rejects empty / whitespace-only text', () => {
    expect(isValidImportItem({ text: '' })).toBe(false);
    expect(isValidImportItem({ text: '   \n\t' })).toBe(false);
  });
  it('accepts non-empty text', () => {
    expect(isValidImportItem({ text: 'a note' })).toBe(true);
  });
});

describe('contentIdempotencyKey', () => {
  it('is a valid UUID and deterministic for the same text+createdAt', () => {
    const k = contentIdempotencyKey('hello', '2026-01-01T00:00:00.000Z');
    expect(k).toMatch(UUID_RE);
    expect(contentIdempotencyKey('hello', '2026-01-01T00:00:00.000Z')).toBe(k);
  });
  it('differs by text and by createdAt (so distinct items do not collide)', () => {
    const base = contentIdempotencyKey('hello', '2026-01-01T00:00:00.000Z');
    expect(contentIdempotencyKey('world', '2026-01-01T00:00:00.000Z')).not.toBe(base);
    expect(contentIdempotencyKey('hello', '2026-02-02T00:00:00.000Z')).not.toBe(base);
  });
  it('collapses two undated imports of identical text to one key', () => {
    expect(contentIdempotencyKey('same text')).toBe(contentIdempotencyKey('same text'));
  });
});

describe('importRequestSchema bounds', () => {
  it('rejects an empty array and one over the max', () => {
    expect(importRequestSchema.safeParse([]).success).toBe(false);
    const tooMany = Array.from({ length: IMPORT_MAX_ITEMS + 1 }, () => ({ text: 'x' }));
    expect(importRequestSchema.safeParse(tooMany).success).toBe(false);
  });
  it('accepts a well-formed batch at the max', () => {
    const ok = Array.from({ length: IMPORT_MAX_ITEMS }, () => ({ text: 'x' }));
    expect(importRequestSchema.safeParse(ok).success).toBe(true);
  });
});
