import type { Entity } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import { type J2Deps, type RollUpCandidate, runJ2RollUp } from './j2.js';

/**
 * Hermetic tests for the §08.6 J2 roll-up ORCHESTRATION (#199): it clusters
 * recurring episodics, rolls each theme up into ONE derived semantic object citing
 * all its sources, embeds it, and NEVER creates a roll-up with an empty
 * derived_from. Side effects (load/synthesize/embed/persist) are injected — no
 * DB/model/network. The clustering math and the DB persistence have their own suites.
 */

const NOW = new Date('2026-07-07T03:00:00.000Z');
const HERE = [1, 0];
const NEAR = [0.95, 0.31]; // cosine to HERE ≈ 0.95 (≥ 0.6 theme gate)

function ent(key: string): Entity {
  return { key, text: key, role: 'thing', resolved: false };
}

function cand(id: string, over: Partial<RollUpCandidate> = {}): RollUpCandidate {
  return {
    id,
    embedding: HERE,
    type: 'episodic',
    salience: 0.5,
    entities: [ent('standup')],
    tags: ['work'],
    summary: `standup note ${id}`,
    text: `standup note ${id}`,
    isPrivate: false,
    ...over,
  };
}

function deps(
  candidates: RollUpCandidate[],
  over: Partial<J2Deps> = {},
): J2Deps & { persistRollUp: ReturnType<typeof vi.fn>; embed: ReturnType<typeof vi.fn> } {
  const persistRollUp = vi.fn(async () => {});
  const embed = vi.fn(async () => [0.1, 0.2, 0.3]);
  return {
    loadCandidates: async () => candidates,
    synthesizeRollUpSummary: async (members) => `theme of ${members.length}`,
    embed,
    persistRollUp,
    ...over,
  } as never;
}

describe('runJ2RollUp', () => {
  // AC: N related episodics → ONE derived semantic object whose derived_from lists all N.
  it('rolls a theme of N sources up into one derived object citing all N', async () => {
    const d = deps([cand('a'), cand('b', { embedding: NEAR }), cand('c')]);
    const result = await runJ2RollUp(d, { userId: 'u1', now: NOW });

    expect(result.themesRolledUp).toBe(1);
    expect(result.sourcesRolledUp).toBe(3);
    expect(result.derivedIds).toHaveLength(1);

    expect(d.persistRollUp).toHaveBeenCalledTimes(1);
    const [derived, sourceIds, embedding, contentHash] = d.persistRollUp.mock.calls[0]!;
    // AC: climbs the ladder to semantic, source='derived'.
    expect(derived.type).toBe('semantic');
    expect(derived.source).toBe('derived');
    // AC: cites every source.
    expect([...sourceIds].sort()).toEqual(['a', 'b', 'c']);
    // AC: embedded (shows up in recall) — vector + content hash present.
    expect(embedding).toEqual([0.1, 0.2, 0.3]);
    expect(contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  // AC: no roll-up is created with an empty derived_from — a non-theme creates nothing.
  it('creates nothing when there is no theme (fewer than 3, or unrelated)', async () => {
    const d = deps([cand('a'), cand('b', { embedding: NEAR })]); // only a pair
    const result = await runJ2RollUp(d, { userId: 'u1', now: NOW });
    expect(result.themesRolledUp).toBe(0);
    expect(d.persistRollUp).not.toHaveBeenCalled();
  });

  // Idempotency: the loader excludes already-rolled-up sources, so a re-run sees
  // nothing fresh and creates nothing.
  it('is a no-op when the loader returns no fresh candidates (idempotent re-run)', async () => {
    const d = deps([]);
    const result = await runJ2RollUp(d, { userId: 'u1', now: NOW });
    expect(result.themesRolledUp).toBe(0);
    expect(result.sourcesRolledUp).toBe(0);
    expect(d.persistRollUp).not.toHaveBeenCalled();
  });

  it('inherits privacy from the sources and persists a fenced roll-up without an embedding', async () => {
    // A private source fences the embed (returns null) — the roll-up is still
    // created (recallable via the keyword doorway), just without a vector.
    const d = deps([cand('a', { isPrivate: true }), cand('b', { embedding: NEAR }), cand('c')], {
      embed: vi.fn(async () => null) as never,
    });
    const result = await runJ2RollUp(d, { userId: 'u1', now: NOW });
    expect(result.themesRolledUp).toBe(1);
    const [derived, , embedding, contentHash] = d.persistRollUp.mock.calls[0]!;
    expect(derived.isPrivate).toBe(true);
    expect(embedding).toBeNull();
    expect(contentHash).toBeNull();
  });

  it('skips a theme whose synthesized summary is empty (no blank roll-up)', async () => {
    const d = deps([cand('a'), cand('b', { embedding: NEAR }), cand('c')], {
      synthesizeRollUpSummary: async () => '   ',
    });
    const result = await runJ2RollUp(d, { userId: 'u1', now: NOW });
    expect(result.themesRolledUp).toBe(0);
    expect(d.persistRollUp).not.toHaveBeenCalled();
  });

  it('unions entities and takes the max salience across the theme', async () => {
    const d = deps([
      cand('a', { salience: 0.3, entities: [ent('standup')] }),
      cand('b', { embedding: NEAR, salience: 0.9, entities: [ent('standup'), ent('infra')] }),
      cand('c', { salience: 0.5, entities: [ent('standup')] }),
    ]);
    await runJ2RollUp(d, { userId: 'u1', now: NOW });
    const [derived] = d.persistRollUp.mock.calls[0]!;
    expect(derived.salience).toBe(0.9);
    expect(derived.entities.map((e: Entity) => e.key).sort()).toEqual(['infra', 'standup']);
  });
});
