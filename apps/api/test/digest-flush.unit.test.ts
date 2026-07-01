import { describe, expect, it } from 'vitest';
import { flushUserDigest } from '../src/modules/notifications/digest-flush-queue.js';
import type { DigestJob } from '../src/modules/notifications/digest-queue.js';

/**
 * Digest drain + coalesce + morning-slot send (#118, ADR-0004) — hermetic, all
 * seams INJECTED (no pg-boss, no DB, no network). This exercises the whole flush
 * core deterministically and demonstrates the "≥70% of a burst collapsed into
 * one digest" AC: a burst of N items → the fake sender records exactly ONE send.
 */

function job(i: number, userId = 'u1'): DigestJob {
  return {
    userId,
    deliveryKey: `notify:mem-${i}:0`,
    notificationId: `notif-${i}`,
    trigger: 'time',
    title: `Reminder ${i}`,
    body: `body ${i}`,
    memoryId: `mem-${i}`,
  };
}

/** A fake harness: an in-memory sink + recorded sends + a one-shot delivery key. */
function harness(items: DigestJob[]) {
  const sent: { token: string; title: string; body: string }[] = [];
  const completed: string[][] = [];
  const delivered: string[] = [];
  const claimedKeys = new Set<string>();

  const deps = {
    now: new Date('2026-07-02T08:30:00Z'),
    drain: async () => ({ ids: items.map((_, i) => `job-${i}`), items }),
    complete: async (ids: string[]) => {
      completed.push(ids);
    },
    claim: async (input: { deliveryKey: string; id?: string }) => {
      // INSERT-on-conflict semantics: first claim of a key wins, rest are null.
      if (claimedKeys.has(input.deliveryKey)) return null;
      claimedKeys.add(input.deliveryKey);
      return { id: `digest-row-${claimedKeys.size}` };
    },
    tokensForUser: async () => [{ token: 'device-A' }, { token: 'device-B' }],
    send: async (token: string, message: { title: string; body: string }) => {
      sent.push({ token, ...message });
    },
    markDelivered: async (id: string) => {
      delivered.push(id);
    },
  };

  return { deps, sent, completed, delivered };
}

describe('flushUserDigest — one coalesced morning ping (#118)', () => {
  it('collapses a burst of 10 diverted items into ONE ping per device (≥70% collapse)', async () => {
    const items = Array.from({ length: 10 }, (_, i) => job(i));
    const { deps, sent, completed, delivered } = harness(items);

    const result = await flushUserDigest('u1', '2026-07-02', deps);

    expect(result.sent).toBe(true);
    expect(result.count).toBe(10);

    // ONE coalesced push per device — not 10. 10 items → 1 ping ⇒ 90% collapse.
    expect(sent).toHaveLength(2); // one per device token, same single ping
    expect(new Set(sent.map((s) => s.title)).size).toBe(1);
    expect(sent[0]!.title).toBe('10 updates from TheBrain');
    for (let i = 0; i < 10; i += 1) {
      expect(sent[0]!.body).toContain(`Reminder ${i}`);
    }

    // The drained sink jobs were acked, and every coalesced item's row + the
    // digest row were marked delivered.
    expect(completed).toEqual([Array.from({ length: 10 }, (_, i) => `job-${i}`)]);
    expect(delivered).toContain('digest-row-1');
    for (let i = 0; i < 10; i += 1) expect(delivered).toContain(`notif-${i}`);
  });

  it('is idempotent — a re-fired flush for the same user+morning sends nothing', async () => {
    const items = Array.from({ length: 3 }, (_, i) => job(i));
    const { deps, sent } = harness(items);

    const first = await flushUserDigest('u1', '2026-07-02', deps);
    expect(first.sent).toBe(true);
    expect(sent).toHaveLength(2); // one ping per device

    // Same key claimed → the second flush wins nothing → no additional sends.
    const second = await flushUserDigest('u1', '2026-07-02', deps);
    expect(second.sent).toBe(false);
    expect(sent).toHaveLength(2); // UNCHANGED — no double-send
  });

  it('no-ops (sends nothing) when the drain finds no pending items', async () => {
    const { deps, sent, completed } = harness([]);
    const result = await flushUserDigest('u1', '2026-07-02', deps);
    expect(result).toEqual({ sent: false, count: 0 });
    expect(sent).toHaveLength(0);
    expect(completed).toHaveLength(0);
  });
});
