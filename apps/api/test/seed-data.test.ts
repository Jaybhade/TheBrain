import { describe, expect, it } from 'vitest';
import { MEMORY_TYPES, TIERS } from '@thebrain/types';
import { tierForHeat } from '@thebrain/core';
import { buildSeedMemories } from '../scripts/seed-data.js';

/**
 * Unit tests for the PURE dev-seed fixture builder (#59). No DB — these assert
 * the acceptance criteria that are checkable on the in-memory corpus.
 */

const USER_ID = '00000000-0000-0000-0000-000000000001';

describe('buildSeedMemories', () => {
  const memories = buildSeedMemories(USER_ID);

  it('produces roughly 30 memories', () => {
    // AC: "~30 realistic memories".
    expect(memories.length).toBeGreaterThanOrEqual(28);
    expect(memories.length).toBeLessThanOrEqual(34);
  });

  it('represents all five memory types', () => {
    // AC: "across ALL five types".
    const types = new Set(memories.map((m) => m.type));
    for (const type of MEMORY_TYPES) {
      expect(types.has(type)).toBe(true);
    }
  });

  it('spans all five tiers via tierForHeat(heat)', () => {
    // AC: "varied heat so all five tiers appear". tier is derived from heat.
    const tiers = new Set(memories.map((m) => tierForHeat(m.heat)));
    for (const tier of TIERS) {
      expect(tiers.has(tier)).toBe(true);
    }
  });

  it('keeps each tier consistent with its heat', () => {
    for (const m of memories) {
      expect(m.tier).toBe(tierForHeat(m.heat));
    }
  });

  it('has at least one memory with non-empty links', () => {
    // AC: "Some memories are linked to each other".
    const linked = memories.filter((m) => m.links.length > 0);
    expect(linked.length).toBeGreaterThanOrEqual(1);
  });

  it('links point at other fixtures in the corpus', () => {
    const ids = new Set(memories.map((m) => m.id));
    for (const m of memories) {
      for (const link of m.links) {
        expect(ids.has(link.toId)).toBe(true);
      }
    }
  });

  it('has at least two private memories', () => {
    // AC: "Some memories are isPrivate: true".
    const privateOnes = memories.filter((m) => m.isPrivate);
    expect(privateOnes.length).toBeGreaterThanOrEqual(2);
  });

  it('scopes every memory to the supplied userId', () => {
    for (const m of memories) {
      expect(m.userId).toBe(USER_ID);
    }
  });

  it('is deterministic — two builds are deeply equal', () => {
    // AC: deterministic corpus (stable ids/content, no random/Date.now).
    expect(buildSeedMemories(USER_ID)).toEqual(buildSeedMemories(USER_ID));
  });

  it('uses valid heat values within [0, 1]', () => {
    for (const m of memories) {
      expect(m.heat).toBeGreaterThanOrEqual(0);
      expect(m.heat).toBeLessThanOrEqual(1);
    }
  });
});
