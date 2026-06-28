import { describe, expect, it } from 'vitest';
import {
  activeFilterChips,
  buildFilterParams,
  emptyFilters,
  emptyStateMessage,
  hasActiveFilters,
  type MemoryFilters,
} from './memory-filters';

const filters = (over: Partial<MemoryFilters> = {}): MemoryFilters => ({
  ...emptyFilters,
  ...over,
});

describe('buildFilterParams', () => {
  it('omits every axis when nothing is set', () => {
    expect(buildFilterParams(emptyFilters)).toEqual({});
  });

  it('trims q and omits a blank/whitespace search', () => {
    expect(buildFilterParams(filters({ q: '   ' }))).toEqual({});
    expect(buildFilterParams(filters({ q: '  foo  ' }))).toEqual({ q: 'foo' });
  });

  it('includes only the active axes (compose)', () => {
    expect(buildFilterParams(filters({ q: 'foo', tier: 'hot', type: 'episodic' }))).toEqual({
      q: 'foo',
      tier: 'hot',
      type: 'episodic',
    });
    expect(buildFilterParams(filters({ tier: 'warm' }))).toEqual({ tier: 'warm' });
  });
});

describe('hasActiveFilters', () => {
  it('is false for the empty state and a whitespace-only search', () => {
    expect(hasActiveFilters(emptyFilters)).toBe(false);
    expect(hasActiveFilters(filters({ q: '   ' }))).toBe(false);
  });

  it('is true when any axis is constrained', () => {
    expect(hasActiveFilters(filters({ q: 'x' }))).toBe(true);
    expect(hasActiveFilters(filters({ tier: 'cold' }))).toBe(true);
    expect(hasActiveFilters(filters({ type: 'semantic' }))).toBe(true);
  });
});

describe('activeFilterChips', () => {
  it('returns no chips for the empty state', () => {
    expect(activeFilterChips(emptyFilters)).toEqual([]);
  });

  it('returns one dismissible chip per active axis in stable order', () => {
    const chips = activeFilterChips(filters({ q: ' foo ', tier: 'hot', type: 'episodic' }));
    expect(chips).toEqual([
      { key: 'q', label: 'text: "foo"' },
      { key: 'tier', label: 'tier: hot' },
      { key: 'type', label: 'type: episodic' },
    ]);
  });

  it('omits axes that are not set', () => {
    expect(activeFilterChips(filters({ type: 'procedural' }))).toEqual([
      { key: 'type', label: 'type: procedural' },
    ]);
  });
});

describe('emptyStateMessage', () => {
  it('falls back to a plain message with no active filters', () => {
    expect(emptyStateMessage(emptyFilters)).toBe('No memories found.');
  });

  it('names the active filters in effect', () => {
    expect(emptyStateMessage(filters({ q: 'foo', tier: 'hot', type: 'episodic' }))).toBe(
      'No memories match "foo" · tier: hot · type: episodic.',
    );
    expect(emptyStateMessage(filters({ tier: 'cool' }))).toBe('No memories match tier: cool.');
  });
});
