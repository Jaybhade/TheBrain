import { logger } from '../../../shared/logger.js';
import { memoryRepository } from '../memory.repository.js';

/**
 * J4 Hebbian link strengthening + edge decay/prune (§08.8, ADR-0008) — the sixth
 * and final consolidation job, the one deferred until the co-activation recall log
 * (#259) existed. Nightly, over the associative `memory_entities` graph:
 *
 *   ① STRENGTHEN — edges binding memories that were CO-RECALLED last night (from
 *      #259's co-activation log) to their shared entity get heavier (bounded
 *      increment, capped at 1). "Cells that fire together wire together."
 *   ② DECAY      — edges left untouched for a full window cool multiplicatively.
 *   ③ PRUNE      — edges decayed below the floor are hard-deleted. Edges are
 *      DERIVED data, so this is the sanctioned §2.3 hard-delete exception; the
 *      count is LOGGED (auditable, like the purge job).
 *
 * The pure math (increment / decay factor / floor / window) lives in
 * `@thebrain/core` (`hebbian.ts`), unit-tested with a frozen clock; this module is
 * the DB orchestration around it. ORDER MATTERS: strengthen BEFORE decay, so an
 * edge reinforced tonight is freshly stamped and outside the decay window (spared);
 * prune LAST, after decay may have pushed an edge below the floor.
 *
 * IDEMPOTENT on `(user_id, night)` like its J1–J6 siblings (ADR-0008): strengthen
 * skips edges already reinforced this night, decay re-stamps so it never cools an
 * edge twice in one night, and prune finds nothing on a re-run — so a
 * resume-after-crash re-run of J4 lands on the same weights. Side effects are
 * injected so the job is unit-testable offline; the harness slots it BETWEEN J3
 * and J5. Quiet-day short-circuit (harness ⓪) skips the whole night, J4 included.
 */

/** The night's co-activation window (matches J1/J3): the last 24h before `now`. */
export const J4_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Injected side effects — production wires the repository. */
export interface J4Deps {
  /**
   * Strengthen edges binding co-recalled memories (co-activation rows since
   * `sinceMs`) to their shared entities. Idempotent on the night. Returns the
   * co-activation rows examined and the edges bumped.
   */
  strengthen(
    userId: string,
    sinceMs: number,
    now: Date,
  ): Promise<{ pairsExamined: number; edgesStrengthened: number }>;
  /** Decay edges untouched for the full decay window (as of `now`). Returns count. */
  decay(userId: string, now: Date): Promise<number>;
  /** Hard-delete (audited) edges below the prune floor. Returns count. */
  prune(userId: string): Promise<number>;
}

/** What one J4 run did, for the audit log + tests. */
export interface J4Result {
  pairsExamined: number;
  edgesStrengthened: number;
  edgesDecayed: number;
  edgesPruned: number;
}

/**
 * Run J4 for one user-night: strengthen co-recalled edges, decay stale edges, then
 * prune sub-floor edges. Deterministic given its injected deps and `now`. The
 * order (strengthen → decay → prune) is load-bearing: a reinforced edge is spared
 * decay, and pruning runs after decay so a just-decayed edge can be swept.
 */
export async function runJ4Hebbian(deps: J4Deps, { userId, now }: { userId: string; now: Date }): Promise<J4Result> {
  const sinceMs = now.getTime() - J4_LOOKBACK_MS;

  const { pairsExamined, edgesStrengthened } = await deps.strengthen(userId, sinceMs, now);
  const edgesDecayed = await deps.decay(userId, now);
  const edgesPruned = await deps.prune(userId);

  const result: J4Result = { pairsExamined, edgesStrengthened, edgesDecayed, edgesPruned };
  logger.info(
    { userId, ...result },
    'J4 Hebbian strengthened co-recalled edges, decayed stale, pruned sub-floor (audited count)',
  );
  return result;
}

/**
 * Production J4 deps: the repository runs the three set-based edge operations, all
 * owner-scoped (invariant §2.1) and reading their constants from `@thebrain/core`.
 */
export const productionJ4Deps: J4Deps = {
  strengthen: (userId, sinceMs, now) => memoryRepository.strengthenCoactivatedEdges(userId, sinceMs, now),
  decay: (userId, now) => memoryRepository.decayStaleEdges(userId, now),
  prune: (userId) => memoryRepository.pruneEdgesBelowFloor(userId),
};

/** The harness entry point (#197 registry): run J4 for a user-night with production deps. */
export function runJ4(ctx: { userId: string; now: Date }): Promise<J4Result> {
  return runJ4Hebbian(productionJ4Deps, ctx);
}
