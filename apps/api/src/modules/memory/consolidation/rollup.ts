import { cosineSimilarity } from './compaction.js';

/**
 * J2 abstraction roll-up (§08.6, ADR-0008) — the pure theme-clustering math.
 * Where J1 merges fragments said in the SAME MOMENT (§08.5), J2 rolls RECURRING
 * experiences up the abstraction ladder (episodic → semantic): five standups
 * captured over weeks become one derived object "standups keep slipping on infra
 * topics". The signal is repetition ACROSS time, so — unlike J1 — there is no
 * time window; a theme is a run of memories about the same thing.
 *
 * Two memories belong to the same theme only when BOTH hold pairwise: they share
 * at least one entity (they're literally about the same person/project/topic) AND
 * their embeddings are cosine-similar ≥ {@link J2_COSINE_THRESHOLD} (they're
 * saying related things about it). Entity overlap alone is too coarse ("work"
 * touches everything); cosine alone drifts across unrelated topics — the two
 * signals together are what make a precise theme. Only runs of ≥
 * {@link J2_MIN_CLUSTER_SIZE} are themes: a one-off isn't knowledge, and a pair is
 * J1's job, not a pattern. This module owns only the deterministic math; the
 * DB/model orchestration is the J2 job that consumes it.
 */

/**
 * §08.6 similarity gate: theme members must be at least this cosine-similar.
 * Deliberately LOOSER than J1's same-moment 0.86 — a recurring theme varies in
 * wording week to week; it need only be clearly related, not near-identical.
 */
export const J2_COSINE_THRESHOLD = 0.6;

/**
 * §08.6 repetition gate: a theme worth rolling up needs at least this many
 * sources. Two related memories are a same-moment merge (J1) or noise; three+ is
 * a pattern — "repeated experiences become knowledge".
 */
export const J2_MIN_CLUSTER_SIZE = 3;

/** The minimal shape theme-clustering needs: an id, its embedding, its entity keys. */
export interface ThemeCandidate {
  id: string;
  embedding: number[];
  /** Normalized entity keys (lowercased/trimmed) — the overlap signal. */
  entityKeys: string[];
}

/** Do two candidates share at least one entity key? (the overlap half of the gate) */
function sharesEntity(a: ThemeCandidate, b: ThemeCandidate): boolean {
  if (a.entityKeys.length === 0 || b.entityKeys.length === 0) return false;
  const set = new Set(a.entityKeys);
  return b.entityKeys.some((k) => set.has(k));
}

/** Same theme — share an entity AND cosine ≥ threshold. Both signals required. */
function sameTheme(a: ThemeCandidate, b: ThemeCandidate): boolean {
  if (!sharesEntity(a, b)) return false;
  return cosineSimilarity(a.embedding, b.embedding) >= J2_COSINE_THRESHOLD;
}

/**
 * Cluster the corpus `candidates` into themes (§08.6) via SINGLE-LINKAGE connected
 * components over the "same theme" edge (shared entity AND cosine ≥ threshold).
 * Only runs of ≥ {@link J2_MIN_CLUSTER_SIZE} are returned — smaller groups aren't a
 * pattern. Deterministic and order-independent: each cluster is a list of ids and
 * the input index order seeds a stable union-find (mirrors {@link clusterSameMoment}).
 */
export function clusterThemes(candidates: ThemeCandidate[]): string[][] {
  const n = candidates.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r]!;
    while (parent[i] !== r) {
      const next = parent[i]!;
      parent[i] = r;
      i = next;
    }
    return r;
  };
  const union = (i: number, j: number) => {
    const ri = find(i);
    const rj = find(j);
    if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (sameTheme(candidates[i]!, candidates[j]!)) union(i, j);
    }
  }

  const byRoot = new Map<number, string[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root)!.push(candidates[i]!.id);
  }
  return [...byRoot.values()].filter((members) => members.length >= J2_MIN_CLUSTER_SIZE);
}
