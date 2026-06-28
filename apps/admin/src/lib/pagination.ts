import type { Paginated } from '@thebrain/types';

/**
 * Pure pagination helpers for the infinite-scroll memory browser (#52). The
 * component owns the IntersectionObserver/DOM wiring; the state arithmetic lives
 * here so it stays unit-testable without a DOM (admin has no jsdom).
 */

/** Per-page view state: the items accrued so far and where the next page sits. */
export type PageState<T> = {
  /** Items appended across every page loaded so far. */
  items: T[];
  /** The cursor to request the NEXT page, or null when the list is exhausted. */
  cursor: string | null;
  /** Whether another page exists (== cursor !== null). Drives the sentinel. */
  hasMore: boolean;
};

/** The empty starting state, before the first page lands. */
export function initialPageState<T>(): PageState<T> {
  return { items: [], cursor: null, hasMore: false };
}

/**
 * Offset-as-cursor decode → a non-negative integer offset. Mirrors the API: a
 * missing, empty, negative, or non-numeric cursor means the first page (0).
 */
export function decodeCursor(cursor?: string | null): number {
  if (!cursor) return 0;
  const offset = Number.parseInt(cursor, 10);
  return Number.isInteger(offset) && offset > 0 ? offset : 0;
}

/**
 * Fold a freshly-fetched page into the running state: append its items and
 * adopt its `nextCursor`. `hasMore` is exactly `nextCursor !== null`, so once
 * the API reports the end the sentinel stops firing — no infinite spinner.
 */
export function appendPage<T>(prev: PageState<T>, page: Paginated<T>): PageState<T> {
  return {
    items: [...prev.items, ...page.items],
    cursor: page.nextCursor,
    hasMore: page.nextCursor !== null,
  };
}
