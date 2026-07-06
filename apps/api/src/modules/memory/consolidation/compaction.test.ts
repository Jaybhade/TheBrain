import { describe, expect, it } from 'vitest';
import type { Entity } from '@thebrain/types';
import {
  COMPACTION_COSINE_THRESHOLD,
  COMPACTION_WINDOW_MS,
  type CompactionCandidate,
  clusterSameMoment,
  cosineSimilarity,
  mergeClusterFields,
} from './compaction.js';

/**
 * Hermetic tests for §08.5 J1 compaction clustering (#198): same-moment fragments
 * cluster only when BOTH cosine ≥ 0.86 AND within ~90 min; the merge unions
 * entities/tags and takes the max salience. Pure — no DB/model/network.
 */

const MIN = 60 * 1000;
const T0 = Date.parse('2026-07-06T09:00:00.000Z');

/** A candidate with a 2-D embedding (enough to control cosine) at `minsAfter` T0. */
function cand(id: string, vec: number[], minsAfter: number): CompactionCandidate {
  return { id, embedding: vec, createdAtMs: T0 + minsAfter * MIN };
}

describe('cosineSimilarity', () => {
  it('is 1 for identical direction, 0 for orthogonal', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 10);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
    expect(cosineSimilarity([1, 1], [2, 2])).toBeCloseTo(1, 10); // scale-invariant
  });
  it('is 0 for a zero vector (no direction)', () => {
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });
});

describe('clusterSameMoment', () => {
  const near = [1, 0.05]; // ~0.9986 cosine vs [1,0]
  const far = [0, 1]; // orthogonal to [1,0]

  it('exposes the §08.5 thresholds', () => {
    expect(COMPACTION_COSINE_THRESHOLD).toBe(0.86);
    expect(COMPACTION_WINDOW_MS).toBe(90 * MIN);
  });

  // AC: three same-moment fragments → one cluster.
  it('groups three high-cosine captures within the window into one cluster', () => {
    const clusters = clusterSameMoment([
      cand('a', [1, 0], 0),
      cand('b', near, 10),
      cand('c', [1, 0.1], 20),
    ]);
    expect(clusters).toHaveLength(1);
    expect([...clusters[0]!].sort()).toEqual(['a', 'b', 'c']);
  });

  // AC: two similar captures 5 hours apart are NOT merged (window respected).
  it('does NOT cluster high-cosine captures outside the ~90-min window', () => {
    const clusters = clusterSameMoment([cand('a', [1, 0], 0), cand('b', near, 5 * 60)]);
    expect(clusters).toEqual([]); // 5h apart → no cluster despite high similarity
  });

  it('does NOT cluster in-window captures that are dissimilar (low cosine)', () => {
    const clusters = clusterSameMoment([cand('a', [1, 0], 0), cand('b', far, 5)]);
    expect(clusters).toEqual([]); // close in time but orthogonal → not the same moment
  });

  it('excludes singletons — only clusters of ≥2 are merge candidates', () => {
    const clusters = clusterSameMoment([cand('solo', [1, 0], 0)]);
    expect(clusters).toEqual([]);
  });

  it('single-linkage: a bridges b and c even if b,c are just over the window from each other', () => {
    // a@0, b@80m (within 90m of a), c@160m (within 90m of b, but 160m from a).
    const clusters = clusterSameMoment([
      cand('a', [1, 0], 0),
      cand('b', [1, 0.05], 80),
      cand('c', [1, 0.1], 160),
    ]);
    expect(clusters).toHaveLength(1);
    expect([...clusters[0]!].sort()).toEqual(['a', 'b', 'c']);
  });

  it('is deterministic and order-independent', () => {
    const a = clusterSameMoment([cand('a', [1, 0], 0), cand('b', near, 10)]);
    const b = clusterSameMoment([cand('b', near, 10), cand('a', [1, 0], 0)]);
    expect(a.map((c) => [...c].sort())).toEqual(b.map((c) => [...c].sort()));
  });
});

describe('mergeClusterFields', () => {
  const ent = (key: string, text: string): Entity => ({ key, text, role: 'thing', resolved: false });

  it('unions entities (by key) and tags, and takes the max salience', () => {
    const merged = mergeClusterFields([
      { salience: 0.4, entities: [ent('priya', 'Priya')], tags: ['a', 'b'] },
      { salience: 0.7, entities: [ent('priya', 'Priya'), ent('peanut', 'peanut')], tags: ['b', 'c'] },
    ]);
    expect(merged.salience).toBe(0.7); // max
    expect(merged.entities.map((e) => e.key).sort()).toEqual(['peanut', 'priya']); // deduped union
    expect([...merged.tags].sort()).toEqual(['a', 'b', 'c']); // deduped union
  });
});
