import { describe, expect, it } from 'vitest';
import type { Paginated } from '@thebrain/types';
import { appendPage, decodeCursor, initialPageState, type PageState } from './pagination';

/** Minimal stand-in row — the helpers are generic over the item shape. */
type Row = { id: string };
const page = (ids: string[], nextCursor: string | null): Paginated<Row> => ({
  items: ids.map((id) => ({ id })),
  nextCursor,
});

describe('decodeCursor', () => {
  it('returns 0 for missing / empty / null cursor (first page)', () => {
    expect(decodeCursor()).toBe(0);
    expect(decodeCursor('')).toBe(0);
    expect(decodeCursor(null)).toBe(0);
  });

  it('parses a positive integer offset', () => {
    expect(decodeCursor('20')).toBe(20);
    expect(decodeCursor('40')).toBe(40);
  });

  it('falls back to 0 for negative or non-numeric cursors', () => {
    expect(decodeCursor('-5')).toBe(0);
    expect(decodeCursor('abc')).toBe(0);
  });
});

describe('initialPageState', () => {
  it('starts empty with no more pages', () => {
    const s = initialPageState<Row>();
    expect(s.items).toEqual([]);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
  });
});

describe('appendPage', () => {
  it('first page: sets items and hasMore when a nextCursor exists', () => {
    const next = appendPage(initialPageState<Row>(), page(['a', 'b'], '20'));
    expect(next.items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(next.cursor).toBe('20');
    expect(next.hasMore).toBe(true);
  });

  it('appends a subsequent page onto the accrued items', () => {
    const prev: PageState<Row> = { items: [{ id: 'a' }], cursor: '20', hasMore: true };
    const next = appendPage(prev, page(['b', 'c'], '40'));
    expect(next.items.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(next.cursor).toBe('40');
    expect(next.hasMore).toBe(true);
  });

  it('end of list: nextCursor null → hasMore false (no spinner loop)', () => {
    const prev: PageState<Row> = { items: [{ id: 'a' }], cursor: '20', hasMore: true };
    const next = appendPage(prev, page(['b'], null));
    expect(next.items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(next.cursor).toBeNull();
    expect(next.hasMore).toBe(false);
  });
});
