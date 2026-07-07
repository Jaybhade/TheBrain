import type { Notification } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import { type J6Deps, runJ6Mining } from './j6.js';

/**
 * Hermetic tests for the §08.8 J6 ORCHESTRATION (#202): mine → score → surface
 * only survivors as idempotent digest-classed insight rows. Side effects injected
 * — no DB/model/queue. The scoring math + the miner queries have their own suites.
 */

const NOW = new Date('2026-07-07T03:00:00.000Z');
const NIGHT = '2026-07-07';

function fakeNotification(over: Partial<Notification> = {}): Notification {
  return {
    id: 'n1',
    userId: 'u1',
    trigger: 'insight',
    title: 't',
    body: 'b',
    memoryId: null,
    deliverAt: NOW.toISOString(),
    deliveredAt: null,
    dismissedAt: null,
    ...over,
  };
}

function deps(over: Partial<J6Deps> = {}): J6Deps & {
  claimInsight: ReturnType<typeof vi.fn>;
  routeToDigest: ReturnType<typeof vi.fn>;
} {
  return {
    loadNeglectedIntents: async () => [],
    loadRecurringThemes: async () => [],
    loadEmotionalClusters: async () => [],
    phrase: async (seed) => seed,
    claimInsight: vi.fn(async (input) => fakeNotification({ id: input.deliveryKey, memoryId: input.memoryId })),
    routeToDigest: vi.fn(),
    ...over,
  } as never;
}

describe('runJ6Mining', () => {
  // AC: a neglected intent → exactly one insight, routed to digest.
  it('surfaces a salient neglected intent as one digest-routed insight', async () => {
    const d = deps({
      loadNeglectedIntents: async () => [{ memoryId: 'm1', text: 'call the dentist', salience: 0.8 }],
    });
    const result = await runJ6Mining(d, { userId: 'u1', night: NIGHT, now: NOW });
    expect(result.surfaced).toBe(1);
    expect(d.claimInsight).toHaveBeenCalledTimes(1);
    const claimArg = d.claimInsight.mock.calls[0]![0];
    expect(claimArg.deliveryKey).toMatch(/^insight:[0-9a-f]{16}:2026-07-07$/);
    expect(claimArg.memoryId).toBe('m1');
    expect(d.routeToDigest).toHaveBeenCalledTimes(1);
  });

  // AC: below-threshold candidates produce zero rows.
  it('suppresses a low-salience intent (below the gate) — no claim, no route', async () => {
    const d = deps({
      loadNeglectedIntents: async () => [{ memoryId: 'm1', text: 'x', salience: 0.0 }],
    });
    const result = await runJ6Mining(d, { userId: 'u1', night: NIGHT, now: NOW });
    expect(result.suppressed).toBe(1);
    expect(result.surfaced).toBe(0);
    expect(d.claimInsight).not.toHaveBeenCalled();
    expect(d.routeToDigest).not.toHaveBeenCalled();
  });

  // AC: emotional insights are routed to digest (never a push) and only when intense.
  it('routes an intense emotional pattern to digest; suppresses a mild one', async () => {
    const intense = deps({ loadEmotionalClusters: async () => [{ tag: 'work', count: 4, arousal: 0.9 }] });
    const r1 = await runJ6Mining(intense, { userId: 'u1', night: NIGHT, now: NOW });
    expect(r1.surfaced).toBe(1);
    expect(intense.routeToDigest).toHaveBeenCalledTimes(1);

    const mild = deps({ loadEmotionalClusters: async () => [{ tag: 'work', count: 4, arousal: 0.3 }] });
    const r2 = await runJ6Mining(mild, { userId: 'u1', night: NIGHT, now: NOW });
    expect(r2.surfaced).toBe(0);
    expect(mild.routeToDigest).not.toHaveBeenCalled();
  });

  // Idempotency: a claim conflict (already surfaced this night) is not re-routed.
  it('counts a delivery-key conflict as a duplicate and does not double-route', async () => {
    const d = deps({
      loadNeglectedIntents: async () => [{ memoryId: 'm1', text: 'call the dentist', salience: 0.8 }],
      claimInsight: vi.fn(async () => null) as never, // conflict → already surfaced
    });
    const result = await runJ6Mining(d, { userId: 'u1', night: NIGHT, now: NOW });
    expect(result.duplicates).toBe(1);
    expect(result.surfaced).toBe(0);
    expect(d.routeToDigest).not.toHaveBeenCalled();
  });
});
