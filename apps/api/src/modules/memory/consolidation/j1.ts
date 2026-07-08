import { randomUUID } from 'node:crypto';
import type { Entity, Memory, MemoryType } from '@thebrain/types';
import { computeHeat, tierForHeat } from '@thebrain/core';
import { memoryRepository } from '../memory.repository.js';
import { getLlmProvider } from '../llm/index.js';
import { CURRENT_ENCODER_VERSION } from '../encoder-version.js';
import { logger } from '../../../shared/logger.js';
import { type CompactionCandidate, clusterSameMoment, mergeClusterFields } from './compaction.js';

/**
 * J1 same-moment compaction job (§08.5, ADR-0008) — the orchestration around the
 * pure {@link clusterSameMoment} math. It loads the day's captures, clusters the
 * same-moment fragments, and merges each cluster into ONE richer object — union
 * entities/tags, max salience, a synthesized summary — tombstoning the fragments
 * with reversible `superseded_by` / `merged_from` back-edges and re-pointing the
 * graph at the merged object (all atomic, via the repository).
 *
 * Idempotent + resumable: the merge is one transaction, and fragments are
 * tombstoned as part of it, so a re-run finds no active fragments to re-cluster
 * (it never double-merges). This is the J1 slot the #197 harness invokes.
 *
 * The side effects (load / synthesize / persist) are injected so the job is
 * unit-testable offline; the production wiring uses the repository + the recall
 * LLM (the "strong-model merge" is fake-by-default, so CI is deterministic).
 */

/** The day's captures window (§08.5 "the day's captures"): the last 24h before `now`. */
export const J1_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** One loaded candidate: the clustering inputs plus the fields a merge needs. */
export interface LoadedCapture {
  id: string;
  embedding: number[] | null;
  createdAtMs: number;
  type: MemoryType;
  salience: number;
  entities: Entity[];
  tags: string[];
  summary: string | null;
  text: string;
  isPrivate: boolean;
}

/** Injected side effects — production wires the repository + LLM; tests inject fakes. */
export interface J1Deps {
  loadCandidates(userId: string, sinceMs: number): Promise<LoadedCapture[]>;
  /** Synthesize the merged summary for a cluster (strong-model; fake-by-default). */
  synthesizeMergedSummary(fragments: LoadedCapture[]): Promise<string>;
  /** Persist the merge atomically (insert merged + edges + tombstone fragments). */
  persistMerge(merged: Memory, fragmentIds: string[], now: Date): Promise<void>;
}

/** What one J1 run did, for the audit log + tests. */
export interface J1Result {
  clustersMerged: number;
  fragmentsMerged: number;
  mergedIds: string[];
}

/**
 * Run J1 compaction for one user-night. Loads the day's active/encoded captures,
 * clusters the same-moment ones (cosine ≥ 0.86 AND ≤ ~90 min), and merges each
 * cluster of ≥2 into one richer object. Candidates without an embedding can't be
 * cosine-clustered, so they're skipped. Deterministic given its injected deps.
 */
export async function runJ1Compaction(
  deps: J1Deps,
  { userId, now }: { userId: string; now: Date },
): Promise<J1Result> {
  const candidates = await deps.loadCandidates(userId, now.getTime() - J1_LOOKBACK_MS);
  const byId = new Map(candidates.map((c) => [c.id, c]));

  const clusterable: CompactionCandidate[] = candidates
    .filter((c) => c.embedding && c.embedding.length > 0)
    .map((c) => ({ id: c.id, embedding: c.embedding!, createdAtMs: c.createdAtMs }));

  const clusters = clusterSameMoment(clusterable);

  const mergedIds: string[] = [];
  let fragmentsMerged = 0;

  for (const clusterIds of clusters) {
    const fragments = clusterIds.map((id) => byId.get(id)!);
    const fields = mergeClusterFields(fragments);
    const summary = await deps.synthesizeMergedSummary(fragments);

    // The merged object inherits the type of its most-salient fragment, starts at
    // the earliest fragment's time (the moment began then), and is private if ANY
    // fragment was (never downgrade privacy). Heat is derived from the max salience.
    const lead = [...fragments].sort((a, b) => b.salience - a.salience)[0]!;
    const createdAtMs = Math.min(...fragments.map((f) => f.createdAtMs));
    const heat = computeHeat({ type: lead.type, lastAccessedMsAgo: 0, accessCount: 0, salience: fields.salience });
    const nowIso = now.toISOString();

    const merged: Memory = {
      id: randomUUID(),
      userId,
      // A consolidation merge is a derived object, not a capture split (#102): it
      // has no parent_capture / origin_text; its lineage lives in `merged_from`.
      parentCapture: null,
      originText: null,
      type: lead.type,
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: fragments.map((f) => f.text).join('\n'),
      text: summary,
      summary,
      heat,
      tier: tierForHeat(heat),
      salience: fields.salience,
      confidence: 0.8,
      accessCount: 0,
      entities: fields.entities,
      tags: fields.tags,
      links: [],
      isPrivate: fragments.some((f) => f.isPrivate),
      version: 1,
      // A finished derived object (#103): stamped with the current encoder so the
      // versioned re-encode backfill does not churn it as a stale raw capture.
      encoderVersion: CURRENT_ENCODER_VERSION,
      provenance: { origin: { source: 'text', at: nowIso }, history: [] },
      typeAttrs: {},
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      lastAccessedAt: null,
      heatAt: nowIso,
      tierChangedAt: null,
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: nowIso,
    };

    await deps.persistMerge(merged, clusterIds, now);
    mergedIds.push(merged.id);
    fragmentsMerged += clusterIds.length;
  }

  const result: J1Result = { clustersMerged: clusters.length, fragmentsMerged, mergedIds };
  logger.info({ userId, ...result }, 'J1 compaction merged same-moment clusters');
  return result;
}

/**
 * Production J1 deps: the repository loads/persists, and the merged summary is
 * synthesized by the recall LLM (`strong` intent). Fake-by-default (no key) →
 * deterministic, so CI stays offline. Deduplicates fragment summaries before
 * synthesis so the model sees each distinct thought once.
 */
export const productionJ1Deps: J1Deps = {
  loadCandidates: (userId, sinceMs) => memoryRepository.loadCompactionCandidates(userId, sinceMs),
  synthesizeMergedSummary: async (fragments) => {
    const distinct = [...new Set(fragments.map((f) => (f.summary ?? f.text).trim()).filter(Boolean))];
    const joined = distinct.join('\n');
    // The §08.5 "strong-model pass". The fake provider returns a deterministic
    // reduction offline; a real model synthesizes a richer merged summary.
    const summary = await getLlmProvider().summarize(joined);
    return summary.trim() || distinct.join('; ');
  },
  persistMerge: (merged, fragmentIds, now) => memoryRepository.persistCompactionMerge(merged, fragmentIds, now),
};

/** The harness entry point (#197 registry): run J1 for a user-night with production deps. */
export function runJ1(ctx: { userId: string; now: Date }): Promise<J1Result> {
  return runJ1Compaction(productionJ1Deps, ctx);
}
