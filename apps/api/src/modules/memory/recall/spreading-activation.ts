import { type FusedHit, reciprocalRankFusion } from '@thebrain/core';
import type { ConfidenceBand } from './confidence.js';
import type { DoorwayHit } from './state-machine.js';

/**
 * Spreading activation (§05.7, ADR-0007) — read-path node ⑦, the "it'll come to
 * me" loop. When the confidence gate (#145) reports a low-confidence MISS, we do
 * not give up: we seed activation from the best partial hits, walk their graph
 * neighbours one hop (#79 `searchByGraph`), widen the temporal window (week →
 * quarter), drop the similarity floor, add trigram variants, and RE-FUSE over the
 * enlarged pool — re-checking confidence each pass.
 *
 * The loop is deliberately BOUNDED: at most {@link MAX_SPREAD_ITERATIONS} passes
 * AND a hard wall-clock ceiling ({@link DEFAULT_SPREAD_DEADLINE_MS}), and it stops
 * the INSTANT confidence clears the miss band. If neither happens, it returns an
 * honest miss — spreading activation widens the net, it never fabricates.
 *
 * This module owns only the bounded control loop + re-fusion (pure, deterministic
 * given its injected seams). The actual widening (graph walk, time-widen,
 * threshold-drop, trigram) is the injected {@link Widener}, and confidence
 * assessment is the injected {@link PoolAssessor} — so the loop is unit-testable
 * offline with fakes, and the live path wires the repository + the #145 bands.
 */

/** Hard cap on widening passes (§05.7): the "it'll come to me" loop is bounded. */
export const MAX_SPREAD_ITERATIONS = 3;

/** Default hard wall-clock ceiling across all passes, in ms (§05.7). */
export const DEFAULT_SPREAD_DEADLINE_MS = 800;

/**
 * Widen the candidate pool for one pass. Given the 1-based `iteration` and the
 * seed entities, return ZERO OR MORE new doorway hit lists to fuse in. This is
 * where a pass gets progressively looser: iteration 1 walks graph neighbours one
 * hop; later iterations widen the time window, drop the similarity floor, and add
 * trigram variants. Injected so the live path wires `searchByGraph` /
 * `searchByTimeRange` / `searchByKeyword` and tests use deterministic fakes.
 */
export type Widener = (iteration: number, seeds: string[]) => Promise<DoorwayHit[][]>;

/** Assess a fused pool → its confidence and §05.6 band. Injected (the #145 gate). */
export type PoolAssessor = (pool: FusedHit[]) => { confidence: number; band: ConfidenceBand };

/** Why the loop stopped: cleared the band, hit the iteration cap, or hit the clock. */
export type SpreadStop = 'cleared' | 'max_iterations' | 'deadline';

export interface SpreadInput {
  /** Seed entities to spread from (from the best partial hits of the miss). */
  seeds: string[];
  /** The pass-1 doorway lists (the miss) that spreading enlarges. */
  initialPool: DoorwayHit[][];
  /** The widening step (graph walk / time-widen / threshold-drop / trigram). */
  widen: Widener;
  /** Confidence assessment over a fused pool (the #145 bands). */
  assess: PoolAssessor;
  /** Max widening passes. Defaults to {@link MAX_SPREAD_ITERATIONS}. */
  maxIterations?: number;
  /** Hard wall-clock ceiling in ms. Defaults to {@link DEFAULT_SPREAD_DEADLINE_MS}. */
  deadlineMs?: number;
  /** Clock source (ms). Defaults to `Date.now`; injected for deterministic tests. */
  now?: () => number;
}

export interface SpreadResult {
  /** True iff a pass cleared the miss band (`band !== 'miss'`). */
  cleared: boolean;
  /** Confidence after the last pass. */
  confidence: number;
  /** Band after the last pass. */
  band: ConfidenceBand;
  /** How many widening passes actually ran (0 if it stopped before widening). */
  iterations: number;
  /** The final fused pool (RRF over the initial + all widened lists). */
  pool: FusedHit[];
  /** Which bound stopped the loop. */
  stoppedBy: SpreadStop;
}

/**
 * Run the bounded §05.7 spreading-activation loop. Fuses the initial pool, and —
 * while below the miss band — widens and re-fuses, re-checking confidence each
 * pass. Stops the instant confidence clears (`cleared`), else at the iteration
 * cap (`max_iterations`) or the wall-clock ceiling (`deadline`). The clock is
 * checked BEFORE each pass, so a pass never starts past the deadline and the loop
 * can never exceed either bound. Returns an honest miss when it never clears.
 */
export async function spreadingActivation(input: SpreadInput): Promise<SpreadResult> {
  const maxIterations = input.maxIterations ?? MAX_SPREAD_ITERATIONS;
  const deadlineMs = input.deadlineMs ?? DEFAULT_SPREAD_DEADLINE_MS;
  const now = input.now ?? Date.now;
  const start = now();

  const lists = [...input.initialPool];
  let pool = reciprocalRankFusion(lists);
  let { confidence, band } = input.assess(pool);

  // Entered on a miss by contract; if the initial pool already clears, stop early.
  if (band !== 'miss') {
    return { cleared: true, confidence, band, iterations: 0, pool, stoppedBy: 'cleared' };
  }

  let iterations = 0;
  let stoppedBy: SpreadStop = 'max_iterations';

  while (iterations < maxIterations) {
    // Hard wall-clock ceiling: never START a pass past the deadline.
    if (now() - start >= deadlineMs) {
      stoppedBy = 'deadline';
      break;
    }

    iterations += 1;
    const widened = await input.widen(iterations, input.seeds);
    lists.push(...widened);
    pool = reciprocalRankFusion(lists);
    ({ confidence, band } = input.assess(pool));

    if (band !== 'miss') {
      stoppedBy = 'cleared';
      break;
    }
  }

  return { cleared: band !== 'miss', confidence, band, iterations, pool, stoppedBy };
}
