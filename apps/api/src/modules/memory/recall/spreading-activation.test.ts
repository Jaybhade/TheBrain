import { describe, expect, it, vi } from 'vitest';
import type { Memory } from '@thebrain/types';
import { buildSeedMemories } from '../../../../scripts/seed-data.js';
import type { DoorwayHit } from './state-machine.js';
import {
  MAX_SPREAD_ITERATIONS,
  type PoolAssessor,
  type Widener,
  spreadingActivation,
} from './spreading-activation.js';

/**
 * Hermetic tests for §05.7 spreading activation (#146) — the "it'll come to me"
 * loop. On a low-confidence miss, seed from the best partial hits, walk graph
 * neighbours one hop, re-fuse, and re-check confidence — bounded to ≤3 iterations
 * and a wall-clock ceiling, stopping the instant confidence clears. Driven over
 * the #59 seed corpus fixtures with a fake 1-hop graph walk (no DB, no network).
 */

const SEED = buildSeedMemories('u1');

/** The real hop-1 of searchByGraph, hermetic: memory ids sharing an entity with `entity`. */
function oneHopFromEntity(memories: Memory[], entity: string): string[] {
  const target = entity.toLowerCase();
  return memories
    .filter((m) => (m.entities ?? []).some((e) => e.text.toLowerCase() === target || e.key === target))
    .map((m) => m.id);
}

/** A doorway list from ids, best-first (score decays with rank). */
function list(ids: string[]): DoorwayHit[] {
  return ids.map((objectId, i) => ({ objectId, score: 1 / (1 + i) }));
}

describe('spreadingActivation', () => {
  it('exposes the §05.7 iteration cap', () => {
    expect(MAX_SPREAD_ITERATIONS).toBe(3);
  });

  // AC: an associative query that misses on pass 1 is found via a 1-hop graph walk.
  it('miss → 1-hop graph spread → hit on the #59 seed corpus', async () => {
    // Two corpus memories share the entity "Priya"; the answer memory is NOT in
    // the pass-1 pool but is reachable one hop from the seed entity.
    const priyaMemories = oneHopFromEntity(SEED, 'Priya');
    expect(priyaMemories.length).toBeGreaterThanOrEqual(2); // corpus really links them
    const answerId = priyaMemories[1]!; // the associatively-linked memory we must surface
    const seedHitId = priyaMemories[0]!;

    // Pass 1 (the miss): only the seed hit, which does NOT answer the ask.
    const initialPool = [list([seedHitId])];

    // Widen: iteration 1 does the 1-hop graph walk from the seed entity.
    const widen: Widener = vi.fn(async (_iter, seeds) =>
      seeds.flatMap((s) => [list(oneHopFromEntity(SEED, s))]),
    );

    // Confidence clears once the answer memory is in the fused pool.
    const assess: PoolAssessor = (pool) =>
      pool.some((h) => h.objectId === answerId)
        ? { confidence: 0.82, band: 'answer' }
        : { confidence: 0.2, band: 'miss' };

    const result = await spreadingActivation({ seeds: ['Priya'], initialPool, widen, assess });

    expect(result.cleared).toBe(true);
    expect(result.stoppedBy).toBe('cleared');
    expect(result.iterations).toBe(1); // found on the first spread
    expect(result.pool.some((h) => h.objectId === answerId)).toBe(true);
    expect(result.band).toBe('answer');
  });

  // AC: the loop never exceeds 3 iterations.
  it('stops at the iteration cap and reports an honest miss when spreading never clears', async () => {
    const widen: Widener = vi.fn(async () => [list(['m-unrelated'])]);
    const assess: PoolAssessor = () => ({ confidence: 0.1, band: 'miss' }); // never clears

    const result = await spreadingActivation({
      seeds: ['nobody'],
      initialPool: [list(['m-seed'])],
      widen,
      assess,
    });

    expect(result.cleared).toBe(false);
    expect(result.iterations).toBe(MAX_SPREAD_ITERATIONS);
    expect(widen).toHaveBeenCalledTimes(MAX_SPREAD_ITERATIONS);
    expect(result.stoppedBy).toBe('max_iterations');
    expect(result.band).toBe('miss');
  });

  // AC: the loop never exceeds the wall-clock ceiling.
  it('stops at the wall-clock ceiling before the iteration cap', async () => {
    let clock = 1_000;
    const now = () => clock;
    // Each widen call burns 500ms of wall-clock; ceiling is 800ms.
    const widen: Widener = vi.fn(async () => {
      clock += 500;
      return [list(['m-x'])];
    });
    const assess: PoolAssessor = () => ({ confidence: 0.1, band: 'miss' });

    const result = await spreadingActivation({
      seeds: ['x'],
      initialPool: [list(['m-seed'])],
      widen,
      assess,
      deadlineMs: 800,
      now,
    });

    // Iteration 1 runs (elapsed 0 < 800); after it elapsed is 500. Iteration 2's
    // pre-check sees elapsed 500 < 800 so it runs too → 1000; iteration 3's
    // pre-check sees 1000 ≥ 800 → stop. So it stops on the clock, under the cap.
    expect(result.stoppedBy).toBe('deadline');
    expect(result.iterations).toBeLessThan(MAX_SPREAD_ITERATIONS);
    expect(result.cleared).toBe(false);
  });

  it('does not widen at all if it is already past the deadline', async () => {
    let clock = 5_000;
    const widen: Widener = vi.fn(async () => [list(['m-x'])]);
    const result = await spreadingActivation({
      seeds: ['x'],
      initialPool: [list(['m-seed'])],
      widen,
      assess: () => ({ confidence: 0.1, band: 'miss' }),
      deadlineMs: 800,
      now: () => {
        clock += 1_000;
        return clock;
      },
    });
    expect(widen).not.toHaveBeenCalled();
    expect(result.iterations).toBe(0);
    expect(result.stoppedBy).toBe('deadline');
  });
});
