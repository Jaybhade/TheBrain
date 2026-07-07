import { describe, expect, it, vi } from 'vitest';
import { type J4Deps, J4_LOOKBACK_MS, runJ4Hebbian } from './j4.js';

/**
 * Hermetic tests for the §08.8 J4 Hebbian ORCHESTRATION (#260): it strengthens
 * co-recalled edges, decays stale ones, then prunes sub-floor ones — in that
 * order. Side effects are injected — no DB/model/network; the edge SQL is covered
 * by the DB integration suite and the pure math by `@thebrain/core`'s hebbian
 * tests. `now` is frozen (invariant §2.6).
 */

const NOW = new Date('2026-07-07T03:00:00.000Z');

function deps(over: Partial<J4Deps> = {}): J4Deps & {
  strengthen: ReturnType<typeof vi.fn>;
  decay: ReturnType<typeof vi.fn>;
  prune: ReturnType<typeof vi.fn>;
} {
  return {
    strengthen: vi.fn(async () => ({ pairsExamined: 0, edgesStrengthened: 0 })),
    decay: vi.fn(async () => 0),
    prune: vi.fn(async () => 0),
    ...over,
  } as never;
}

describe('runJ4Hebbian', () => {
  it('reports the strengthen/decay/prune counts from its deps', async () => {
    const d = deps({
      strengthen: vi.fn(async () => ({ pairsExamined: 4, edgesStrengthened: 6 })),
      decay: vi.fn(async () => 3),
      prune: vi.fn(async () => 2),
    });
    const result = await runJ4Hebbian(d, { userId: 'u1', now: NOW });
    expect(result).toEqual({ pairsExamined: 4, edgesStrengthened: 6, edgesDecayed: 3, edgesPruned: 2 });
  });

  it('passes the 24h co-activation window and the frozen now to strengthen', async () => {
    const d = deps();
    await runJ4Hebbian(d, { userId: 'u1', now: NOW });
    expect(d.strengthen).toHaveBeenCalledWith('u1', NOW.getTime() - J4_LOOKBACK_MS, NOW);
    expect(d.decay).toHaveBeenCalledWith('u1', NOW);
    expect(d.prune).toHaveBeenCalledWith('u1');
  });

  // Order is load-bearing: strengthen BEFORE decay (a reinforced edge is spared),
  // prune LAST (after decay may push an edge below the floor).
  it('runs strengthen → decay → prune in that order', async () => {
    const calls: string[] = [];
    const d = deps({
      strengthen: vi.fn(async () => {
        calls.push('strengthen');
        return { pairsExamined: 0, edgesStrengthened: 0 };
      }),
      decay: vi.fn(async () => {
        calls.push('decay');
        return 0;
      }),
      prune: vi.fn(async () => {
        calls.push('prune');
        return 0;
      }),
    });
    await runJ4Hebbian(d, { userId: 'u1', now: NOW });
    expect(calls).toEqual(['strengthen', 'decay', 'prune']);
  });

  it('runs cleanly with no co-activation and no stale edges (all zero)', async () => {
    const result = await runJ4Hebbian(deps(), { userId: 'u1', now: NOW });
    expect(result).toEqual({ pairsExamined: 0, edgesStrengthened: 0, edgesDecayed: 0, edgesPruned: 0 });
  });
});
