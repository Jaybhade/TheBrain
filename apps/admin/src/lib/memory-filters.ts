import type { MemoryType, Tier } from '@thebrain/types';

/**
 * Pure filter helpers for the memory browser (#56). The component owns the
 * inputs/chips/debounce wiring; the state→params and state→chips arithmetic
 * lives here so it stays unit-testable without a DOM (admin has no jsdom).
 *
 * Scope is text + tier + type only — NO tag filter, NO embedding search (the
 * issue title mentions "tag" but the criteria + out-of-scope exclude it).
 */

/** The three browse axes. Empty string / undefined on any axis means "no filter". */
export type MemoryFilters = {
  /** Free-text search; trimmed-empty means no text filter. */
  q: string;
  /** Exact tier, or '' for All. */
  tier: Tier | '';
  /** Exact type, or '' for All. */
  type: MemoryType | '';
};

/** The empty filter state — no axis constrained. */
export const emptyFilters: MemoryFilters = { q: '', tier: '', type: '' };

/** Optional API query params, only the active axes present. */
export type MemoryFilterParams = {
  q?: string;
  tier?: Tier;
  type?: MemoryType;
};

/**
 * Build the API query params from filter state: include only the active axes.
 * `q` is trimmed; a blank/whitespace search contributes no `q` param (mirrors
 * the server schema, which rejects an empty `q`). 'All' (== '') tier/type are
 * omitted so the server applies no constraint on that axis.
 */
export function buildFilterParams(filters: MemoryFilters): MemoryFilterParams {
  const params: MemoryFilterParams = {};
  const q = filters.q.trim();
  if (q) params.q = q;
  if (filters.tier) params.tier = filters.tier;
  if (filters.type) params.type = filters.type;
  return params;
}

/** Whether any axis is constrained (drives the active-chip row + empty state). */
export function hasActiveFilters(filters: MemoryFilters): boolean {
  return filters.q.trim() !== '' || filters.tier !== '' || filters.type !== '';
}

/** One dismissible active-filter chip: which axis it clears and its label. */
export type ActiveFilterChip = {
  /** The axis this chip controls — clearing it resets that axis. */
  key: keyof MemoryFilters;
  /** Human label, e.g. `text: "foo"`, `tier: hot`, `type: episodic`. */
  label: string;
};

/**
 * The dismissible chips for the active filters, in a stable order
 * (text → tier → type). Each chip names the axis it clears. An inactive axis
 * contributes no chip.
 */
export function activeFilterChips(filters: MemoryFilters): ActiveFilterChip[] {
  const chips: ActiveFilterChip[] = [];
  const q = filters.q.trim();
  if (q) chips.push({ key: 'q', label: `text: "${q}"` });
  if (filters.tier) chips.push({ key: 'tier', label: `tier: ${filters.tier}` });
  if (filters.type) chips.push({ key: 'type', label: `type: ${filters.type}` });
  return chips;
}

/**
 * The empty-state message naming the filters in effect, e.g.
 * `No memories match "foo" · tier: hot · type: episodic.` When no axis is
 * active this returns the plain "No memories found." fallback (the caller
 * normally only shows the named variant when filters are active).
 */
export function emptyStateMessage(filters: MemoryFilters): string {
  const q = filters.q.trim();
  const parts: string[] = [];
  if (q) parts.push(`"${q}"`);
  if (filters.tier) parts.push(`tier: ${filters.tier}`);
  if (filters.type) parts.push(`type: ${filters.type}`);
  if (parts.length === 0) return 'No memories found.';
  return `No memories match ${parts.join(' · ')}.`;
}
