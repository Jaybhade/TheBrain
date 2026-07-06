import type { Entity } from '@thebrain/types';

/**
 * J1 same-moment compaction (§08.5, ADR-0008) — the pure clustering + field-merge
 * math. Fragmented captures said within the same moment ("call mom", "mom's
 * birthday friday", "buy mom flowers" within an hour) pollute recall; compaction
 * merges each such cluster into one richer object every night, reversibly.
 *
 * A cluster is same-moment only when BOTH conditions hold pairwise: cosine
 * similarity ≥ 0.86 (they're about the same thing) AND within a ~90-minute window
 * (they're the same sitting). High similarity ALONE is a recurring THEME (J2's
 * job, §08.6), not a merge — the time window is what makes it "same moment". This
 * module owns only the deterministic math; the DB/model orchestration is the J1
 * job that consumes it.
 */

/** §08.5 similarity gate: captures must be at least this cosine-similar to merge. */
export const COMPACTION_COSINE_THRESHOLD = 0.86;

/** §08.5 time gate: captures must be within this window (~90 min) to be "same moment". */
export const COMPACTION_WINDOW_MS = 90 * 60 * 1000;

/** The minimal shape clustering needs: an id, its embedding, and when it was captured. */
export interface CompactionCandidate {
  id: string;
  embedding: number[];
  createdAtMs: number;
}

/** Cosine similarity of two equal-length vectors; 0 when either has no magnitude. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Are two candidates "same moment" — both cosine ≥ threshold AND within the window? */
function sameMoment(a: CompactionCandidate, b: CompactionCandidate): boolean {
  if (Math.abs(a.createdAtMs - b.createdAtMs) > COMPACTION_WINDOW_MS) return false;
  return cosineSimilarity(a.embedding, b.embedding) >= COMPACTION_COSINE_THRESHOLD;
}

/**
 * Cluster the night's `candidates` into same-moment groups (§08.5) via SINGLE-
 * LINKAGE connected components over the "same moment" edge (cosine ≥ 0.86 AND
 * ≤ ~90 min). Only clusters of ≥2 are returned — a lone capture has nothing to
 * merge with. Deterministic and order-independent: each returned cluster is a
 * list of ids, and the candidate index order seeds a stable union-find.
 */
export function clusterSameMoment(candidates: CompactionCandidate[]): string[][] {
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
      if (sameMoment(candidates[i]!, candidates[j]!)) union(i, j);
    }
  }

  // Gather members per root, preserving input order within each cluster.
  const byRoot = new Map<number, string[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root)!.push(candidates[i]!.id);
  }
  return [...byRoot.values()].filter((members) => members.length >= 2);
}

/** The mergeable fields of one fragment. */
export interface MergeableFields {
  salience: number;
  entities: Entity[];
  tags: string[];
}

/** The merged field set: union of entities (by key) + tags, and the MAX salience. */
export interface MergedFields {
  salience: number;
  entities: Entity[];
  tags: string[];
}

/**
 * Merge a cluster's fields into the one richer object (§08.5): the UNION of
 * entities (deduped by `key`, first occurrence wins) and tags, and the MAXIMUM
 * salience across the fragments (the moment is at least as important as its most
 * important fragment). Pure; input order is preserved in the unions for determinism.
 */
export function mergeClusterFields(fragments: MergeableFields[]): MergedFields {
  const entities: Entity[] = [];
  const seenEntity = new Set<string>();
  const tags: string[] = [];
  const seenTag = new Set<string>();
  let salience = 0;

  for (const fragment of fragments) {
    salience = Math.max(salience, fragment.salience);
    for (const entity of fragment.entities) {
      if (!seenEntity.has(entity.key)) {
        seenEntity.add(entity.key);
        entities.push(entity);
      }
    }
    for (const tag of fragment.tags) {
      if (!seenTag.has(tag)) {
        seenTag.add(tag);
        tags.push(tag);
      }
    }
  }

  return { salience, entities, tags };
}
