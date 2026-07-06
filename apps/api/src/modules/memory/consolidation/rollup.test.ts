import { describe, expect, it } from 'vitest';
import { J2_MIN_CLUSTER_SIZE, type ThemeCandidate, clusterThemes } from './rollup.js';

/**
 * Hermetic tests for the §08.6 J2 theme-clustering math (#199): a theme requires
 * BOTH signals pairwise — shared entity AND cosine ≥ threshold — and needs
 * ≥ J2_MIN_CLUSTER_SIZE members (a pattern, not a pair). Pure; no DB/model.
 */

// Unit vectors: [1,0] and a slight rotation stay ≥0.6 cosine; [0,1] is orthogonal (0).
const HERE = [1, 0];
const NEAR = [0.95, 0.31]; // cosine to HERE ≈ 0.95
const FAR = [0, 1]; // cosine to HERE = 0

function cand(id: string, embedding: number[], entityKeys: string[]): ThemeCandidate {
  return { id, embedding, entityKeys };
}

describe('clusterThemes', () => {
  it('rolls up a run of ≥3 sharing an entity AND cosine-similar', () => {
    const themes = clusterThemes([
      cand('a', HERE, ['standup']),
      cand('b', NEAR, ['standup', 'infra']),
      cand('c', HERE, ['standup']),
    ]);
    expect(themes).toHaveLength(1);
    expect([...themes[0]!].sort()).toEqual(['a', 'b', 'c']);
  });

  it('does NOT cluster when they share an entity but are not cosine-similar', () => {
    const themes = clusterThemes([
      cand('a', HERE, ['work']),
      cand('b', FAR, ['work']),
      cand('c', FAR, ['work']),
    ]);
    // a is orthogonal to b/c (cosine 0 < 0.6); b–c ARE similar (both FAR) and share
    // 'work' → that's only a pair, below the min size → no theme.
    expect(themes).toHaveLength(0);
  });

  it('does NOT cluster cosine-similar memories that share no entity', () => {
    const themes = clusterThemes([
      cand('a', HERE, ['alpha']),
      cand('b', HERE, ['beta']),
      cand('c', HERE, ['gamma']),
    ]);
    expect(themes).toHaveLength(0);
  });

  it('drops runs smaller than the min size (a pair is J1/noise, not a theme)', () => {
    expect(J2_MIN_CLUSTER_SIZE).toBe(3);
    const themes = clusterThemes([cand('a', HERE, ['x']), cand('b', NEAR, ['x'])]);
    expect(themes).toHaveLength(0);
  });

  it('ignores candidates with no entity keys (nothing to overlap on)', () => {
    const themes = clusterThemes([cand('a', HERE, []), cand('b', HERE, []), cand('c', HERE, [])]);
    expect(themes).toHaveLength(0);
  });

  it('is order-independent (single-linkage union-find is deterministic)', () => {
    const members = [cand('a', HERE, ['t']), cand('b', NEAR, ['t']), cand('c', HERE, ['t'])];
    const forward = clusterThemes(members).map((c) => [...c].sort());
    const reversed = clusterThemes([...members].reverse()).map((c) => [...c].sort());
    expect(reversed).toEqual(forward);
  });

  it('keeps two distinct themes separate (different entities, no cross-link)', () => {
    const themes = clusterThemes([
      cand('a1', HERE, ['standup']),
      cand('a2', NEAR, ['standup']),
      cand('a3', HERE, ['standup']),
      cand('b1', FAR, ['gym']),
      cand('b2', FAR, ['gym']),
      cand('b3', FAR, ['gym']),
    ]);
    expect(themes).toHaveLength(2);
    expect(themes.every((t) => t.length === 3)).toBe(true);
  });
});
