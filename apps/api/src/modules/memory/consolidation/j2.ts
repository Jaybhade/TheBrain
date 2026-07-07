import { createHash, randomUUID } from 'node:crypto';
import type { Entity, Memory, MemoryType } from '@thebrain/types';
import { computeHeat, tierForHeat } from '@thebrain/core';
import { memoryRepository } from '../memory.repository.js';
import { getLlmProvider } from '../llm/index.js';
import { getEmbeddingProvider } from '../embedding/index.js';
import { embedForEncode } from '../encode-queue.js';
import { CURRENT_ENCODER_VERSION } from '../encoder-version.js';
import { logger } from '../../../shared/logger.js';
import { mergeClusterFields } from './compaction.js';
import { type ThemeCandidate, clusterThemes } from './rollup.js';

/**
 * J2 abstraction roll-up job (§08.6, ADR-0008) — the orchestration around the
 * pure {@link clusterThemes} math. It clusters the corpus's recurring episodics
 * into themes and rolls each up into ONE new higher-level object
 * (`type='semantic'`, `source='derived'`) whose `derived_from[]` cites every
 * source. Unlike J1 (which tombstones its fragments), a roll-up DERIVES — the
 * sources stay active and recallable. The new object goes through the normal
 * encode path (embedded off its summary, graph-linked) so it is recallable like
 * any capture.
 *
 * Invariants:
 *  - A roll-up is NEVER created with an empty `derived_from` — a summary that
 *    can't cite its sources is a hallucination (hard-guarded here).
 *  - Idempotent: sources already cited by an existing roll-up are excluded before
 *    clustering, so a re-run finds no fresh theme and creates nothing.
 *
 * Side effects (load / synthesize / embed / persist) are injected so the job is
 * unit-testable offline; production wires the repository + the recall LLM +
 * embedder (both fake-by-default, so CI is deterministic).
 */

/** One corpus memory eligible to be rolled up: clustering inputs + merge fields. */
export interface RollUpCandidate {
  id: string;
  embedding: number[] | null;
  type: MemoryType;
  salience: number;
  entities: Entity[];
  tags: string[];
  summary: string | null;
  text: string;
  isPrivate: boolean;
}

/** Injected side effects — production wires the repository + LLM + embedder. */
export interface J2Deps {
  /**
   * Load the roll-up candidates: the user's active/encoded EPISODIC memories that
   * are NOT already cited by an existing roll-up (that exclusion is what makes a
   * re-run idempotent). Sources of a prior roll-up stay active but aren't re-rolled.
   */
  loadCandidates(userId: string): Promise<RollUpCandidate[]>;
  /** Synthesize the roll-up summary for a theme (strong-model; fake-by-default). */
  synthesizeRollUpSummary(members: RollUpCandidate[]): Promise<string>;
  /** Embed the roll-up's summary (privacy-fenced); null when nothing embeddable. */
  embed(summary: string, isPrivate: boolean): Promise<number[] | null>;
  /**
   * Persist one roll-up atomically: insert the derived object (with embedding +
   * `derived_from` + graph edges), leaving the sources ACTIVE. Never tombstones.
   */
  persistRollUp(
    derived: Memory,
    sourceIds: string[],
    embedding: number[] | null,
    contentHash: string | null,
    now: Date,
  ): Promise<void>;
}

/** What one J2 run did, for the audit log + tests. */
export interface J2Result {
  themesRolledUp: number;
  sourcesRolledUp: number;
  derivedIds: string[];
}

/**
 * Run J2 roll-up for one user-night. Clusters the corpus's recurring episodics
 * into themes and rolls each (≥3 sources) up into one derived semantic object
 * citing all its sources. Candidates without an embedding can't be theme-clustered
 * by cosine, so they're skipped. Deterministic given its injected deps.
 */
export async function runJ2RollUp(deps: J2Deps, { userId, now }: { userId: string; now: Date }): Promise<J2Result> {
  const candidates = await deps.loadCandidates(userId);
  const byId = new Map(candidates.map((c) => [c.id, c]));

  const clusterable: ThemeCandidate[] = candidates
    .filter((c) => c.embedding && c.embedding.length > 0)
    .map((c) => ({
      id: c.id,
      embedding: c.embedding!,
      entityKeys: [...new Set(c.entities.map((e) => e.key.toLowerCase().trim()).filter(Boolean))],
    }));

  const themes = clusterThemes(clusterable);

  const derivedIds: string[] = [];
  let sourcesRolledUp = 0;

  for (const sourceIds of themes) {
    // Hard invariant: never roll up with no sources to cite (defence-in-depth —
    // clusterThemes already guarantees ≥ J2_MIN_CLUSTER_SIZE).
    if (sourceIds.length === 0) {
      logger.warn({ userId }, 'J2 skipped a theme with no sources (empty derived_from guard)');
      continue;
    }

    const members = sourceIds.map((id) => byId.get(id)!);
    const fields = mergeClusterFields(members);
    const summary = await deps.synthesizeRollUpSummary(members);

    if (!summary.trim()) {
      logger.warn({ userId, sourceIds }, 'J2 skipped a theme whose roll-up summary was empty');
      continue;
    }

    const embedding = await deps.embed(summary, members.some((m) => m.isPrivate));
    const contentHash = embedding ? createHash('sha256').update(summary).digest('hex') : null;

    // The roll-up climbs the ladder to SEMANTIC (a fact/belief distilled from
    // events) regardless of the sources' types, is private if ANY source was
    // (never downgrade privacy), and starts at `now` (the abstraction was formed
    // tonight). Heat derives from the theme's max salience.
    const heat = computeHeat({ type: 'semantic', lastAccessedMsAgo: 0, accessCount: 0, salience: fields.salience });
    const nowIso = now.toISOString();

    const derived: Memory = {
      id: randomUUID(),
      userId,
      // A roll-up is a derived object, not a capture split (#102): no
      // parent_capture / origin_text; its lineage lives in `derived_from`.
      parentCapture: null,
      originText: null,
      type: 'semantic',
      status: 'active',
      encodeState: 'encoded',
      source: 'derived',
      rawText: summary,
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
      isPrivate: members.some((m) => m.isPrivate),
      version: 1,
      // A finished derived roll-up (#103): stamped with the current encoder so the
      // versioned re-encode backfill does not churn it as a stale raw capture.
      encoderVersion: CURRENT_ENCODER_VERSION,
      provenance: { origin: { source: 'derived', at: nowIso }, history: [] },
      typeAttrs: {},
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      lastAccessedAt: null,
      heatAt: nowIso,
      tierChangedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await deps.persistRollUp(derived, sourceIds, embedding, contentHash, now);
    derivedIds.push(derived.id);
    sourcesRolledUp += sourceIds.length;
  }

  const result: J2Result = { themesRolledUp: derivedIds.length, sourcesRolledUp, derivedIds };
  logger.info({ userId, ...result }, 'J2 rolled recurring themes up the abstraction ladder');
  return result;
}

/**
 * Production J2 deps: the repository loads candidates / persists the roll-up, the
 * summary is synthesized by the recall LLM (`strong` intent, fake-by-default), and
 * the embed is privacy-fenced (a private roll-up never goes to a third-party
 * embedder — it stays recallable via the in-Postgres keyword doorway).
 */
export const productionJ2Deps: J2Deps = {
  loadCandidates: (userId) => memoryRepository.loadRollUpCandidates(userId),
  synthesizeRollUpSummary: async (members) => {
    const distinct = [...new Set(members.map((m) => (m.summary ?? m.text).trim()).filter(Boolean))];
    const summary = await getLlmProvider().summarize(distinct.join('\n'));
    return summary.trim() || distinct.join('; ');
  },
  embed: (summary, isPrivate) => embedForEncode(getEmbeddingProvider(), { isPrivate, text: summary }),
  persistRollUp: (derived, sourceIds, embedding, contentHash, now) =>
    memoryRepository.persistRollUp(derived, sourceIds, embedding, contentHash, now),
};

/** The harness entry point (#197 registry): run J2 for a user-night with production deps. */
export function runJ2(ctx: { userId: string; now: Date }): Promise<J2Result> {
  return runJ2RollUp(productionJ2Deps, ctx);
}
