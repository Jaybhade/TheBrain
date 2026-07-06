import { createHash } from 'node:crypto';
import { logger } from '../../../shared/logger.js';
import { recomputeForUser } from '../heat-recompute-queue.js';
import { embedForEncode } from '../encode-queue.js';
import { getEmbeddingProvider } from '../embedding/index.js';
import { memoryRepository } from '../memory.repository.js';

/**
 * J3 nightly decay & re-tier (§08 J3, ADR-0008) — deliberately THIN. It reuses the
 * ADR-0005 heat engine verbatim over the user's corpus (recompute heat, migrate
 * tiers under the §06.5 hysteresis + dwell gates — automatic drift, NOT a recall
 * re-warm) and re-embeds the objects the same night's J1/J2 CHANGED so the vector
 * index tracks their new summaries. This is orchestration, not reimplementation:
 * the heat math (#130–#134) and the encoder's content-hash embed cache (#97) both
 * already exist; J3 just calls them for one user-night.
 *
 * The re-embed goes through the content-hash cache: an object whose summary is
 * unchanged since its last embed skips the provider call, so a re-run costs
 * nothing and J3 is idempotent. Side effects are injected for offline unit tests.
 */

/** The night's window (matches J1): the last 24h before `now`. */
export const J3_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** True when `summary` differs from what was last embedded (content-hash miss). */
export function needsReembed(storedHash: string | null, summary: string): boolean {
  return storedHash !== createHash('sha256').update(summary).digest('hex');
}

/** One object created this night that may need re-embedding (a J1 merge output). */
export interface ReembedCandidate {
  id: string;
  summary: string | null;
  text: string;
  isPrivate: boolean;
  contentHash: string | null;
}

/** Injected side effects — production wires the heat engine + embedder + repo. */
export interface J3Deps {
  recompute(userId: string, now: Date): Promise<{ recomputed: number; reTiered: number }>;
  loadReembedCandidates(userId: string, sinceMs: number): Promise<ReembedCandidate[]>;
  /** Embed the candidate's summary if it changed; returns true iff it embedded. */
  reEmbed(candidate: ReembedCandidate): Promise<boolean>;
}

export interface J3Result {
  recomputed: number;
  reTiered: number;
  reEmbedded: number;
  skipped: number;
}

/**
 * Run J3 for one user-night: recompute + re-tier the corpus (via the shared heat
 * engine), then re-embed the night's changed objects through the content-hash
 * cache (unchanged summaries are skipped). Idempotent — a second run recomputes to
 * the same heat and finds every summary already embedded, so it re-embeds nothing.
 */
export async function runJ3Decay(deps: J3Deps, { userId, now }: { userId: string; now: Date }): Promise<J3Result> {
  const { recomputed, reTiered } = await deps.recompute(userId, now);

  const candidates = await deps.loadReembedCandidates(userId, now.getTime() - J3_LOOKBACK_MS);
  let reEmbedded = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    if (await deps.reEmbed(candidate)) reEmbedded += 1;
    else skipped += 1;
  }

  const result: J3Result = { recomputed, reTiered, reEmbedded, skipped };
  logger.info({ userId, ...result }, 'J3 decay/re-tier recomputed heat + re-embedded changed objects');
  return result;
}

/**
 * Production J3 deps: the shared per-user heat recompute, the "created this night"
 * loader, and a content-hash-cached re-embed (privacy-fenced — a private summary
 * never goes to a third-party embedder). A cache hit or a fenced embed returns
 * false (nothing embedded), which is what makes the re-run a no-op.
 */
export const productionJ3Deps: J3Deps = {
  recompute: (userId, now) => recomputeForUser(userId, now),
  loadReembedCandidates: (userId, sinceMs) => memoryRepository.loadReembedCandidates(userId, sinceMs),
  reEmbed: async (candidate) => {
    const summary = (candidate.summary ?? candidate.text).trim();
    if (!summary) return false;
    if (!needsReembed(candidate.contentHash, summary)) return false; // content-hash cache hit → skip
    const vector = await embedForEncode(getEmbeddingProvider(), { isPrivate: candidate.isPrivate, text: summary });
    if (!vector) return false; // privacy-fenced (private + third-party embedder)
    const hash = createHash('sha256').update(summary).digest('hex');
    await memoryRepository.setEmbedding(candidate.id, vector, hash);
    return true;
  },
};

/** The harness entry point (#197 registry): run J3 for a user-night with production deps. */
export function runJ3(ctx: { userId: string; now: Date }): Promise<J3Result> {
  return runJ3Decay(productionJ3Deps, ctx);
}
