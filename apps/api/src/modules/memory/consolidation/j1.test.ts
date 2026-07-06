import { describe, expect, it, vi } from 'vitest';
import type { Entity, Memory } from '@thebrain/types';
import { type J1Deps, type LoadedCapture, runJ1Compaction } from './j1.js';

/**
 * Hermetic tests for the §08.5 J1 compaction ORCHESTRATION (#198): loads the day's
 * captures, clusters same-moment fragments, and hands one merged object per
 * cluster to `persistMerge` (union entities/tags, max salience). Side effects are
 * injected, so no DB/model/network is touched — the atomic persist + tombstone is
 * covered by the DB integration suite.
 */

const T0 = Date.parse('2026-07-06T09:00:00.000Z');
const NOW = new Date('2026-07-06T12:00:00.000Z');
const ent = (key: string, text: string): Entity => ({ key, text, role: 'thing', resolved: false });

function cap(over: Partial<LoadedCapture> & { id: string }): LoadedCapture {
  return {
    embedding: [1, 0],
    createdAtMs: T0,
    type: 'episodic',
    salience: 0.5,
    entities: [],
    tags: [],
    summary: `summary ${over.id}`,
    text: `text ${over.id}`,
    isPrivate: false,
    ...over,
  };
}

function deps(candidates: LoadedCapture[]): J1Deps & { persistMerge: ReturnType<typeof vi.fn> } {
  return {
    loadCandidates: async () => candidates,
    synthesizeMergedSummary: async () => 'merged summary',
    persistMerge: vi.fn(async () => {}),
  };
}

describe('runJ1Compaction', () => {
  // AC: three same-moment fragments → one merged object (union entities, max salience).
  it('merges a same-moment cluster into one object with union entities + max salience', async () => {
    const candidates = [
      cap({ id: 'a', embedding: [1, 0], createdAtMs: T0, salience: 0.4, entities: [ent('priya', 'Priya')], tags: ['x'] }),
      cap({ id: 'b', embedding: [1, 0.05], createdAtMs: T0 + 10 * 60000, salience: 0.7, entities: [ent('peanut', 'peanut')], tags: ['y'] }),
      cap({ id: 'c', embedding: [1, 0.1], createdAtMs: T0 + 20 * 60000, salience: 0.3, entities: [ent('priya', 'Priya')], tags: ['x'] }),
    ];
    const d = deps(candidates);
    const result = await runJ1Compaction(d, { userId: 'u1', now: NOW });

    expect(result.clustersMerged).toBe(1);
    expect(result.fragmentsMerged).toBe(3);
    expect(result.mergedIds).toHaveLength(1);

    expect(d.persistMerge).toHaveBeenCalledOnce();
    const [merged, fragmentIds] = d.persistMerge.mock.calls[0]! as [Memory, string[]];
    expect([...fragmentIds].sort()).toEqual(['a', 'b', 'c']);
    expect(merged.salience).toBe(0.7); // max
    expect(merged.entities.map((e) => e.key).sort()).toEqual(['peanut', 'priya']); // union
    expect([...merged.tags].sort()).toEqual(['x', 'y']);
    expect(merged.summary).toBe('merged summary');
    expect(merged.status).toBe('active');
    expect(merged.type).toBe('episodic'); // lead (max-salience) fragment's type
  });

  // AC: two similar captures far apart are NOT merged.
  it('does not merge captures outside the ~90-min window', async () => {
    const d = deps([
      cap({ id: 'a', embedding: [1, 0], createdAtMs: T0 }),
      cap({ id: 'b', embedding: [1, 0.02], createdAtMs: T0 + 5 * 60 * 60000 }), // 5h later
    ]);
    const result = await runJ1Compaction(d, { userId: 'u1', now: NOW });
    expect(result.clustersMerged).toBe(0);
    expect(d.persistMerge).not.toHaveBeenCalled();
  });

  it('skips candidates with no embedding (can not be cosine-clustered)', async () => {
    const d = deps([
      cap({ id: 'a', embedding: null, createdAtMs: T0 }),
      cap({ id: 'b', embedding: null, createdAtMs: T0 + 60000 }),
    ]);
    const result = await runJ1Compaction(d, { userId: 'u1', now: NOW });
    expect(result.clustersMerged).toBe(0);
    expect(d.persistMerge).not.toHaveBeenCalled();
  });

  it('marks the merged object private if ANY fragment was private (never downgrades)', async () => {
    const d = deps([
      cap({ id: 'a', embedding: [1, 0], createdAtMs: T0, isPrivate: false }),
      cap({ id: 'b', embedding: [1, 0.03], createdAtMs: T0 + 60000, isPrivate: true }),
    ]);
    await runJ1Compaction(d, { userId: 'u1', now: NOW });
    const [merged] = d.persistMerge.mock.calls[0]! as [Memory];
    expect(merged.isPrivate).toBe(true);
  });
});
