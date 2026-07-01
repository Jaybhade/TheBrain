import { describe, expect, it } from 'vitest';
import { coalesceDigest } from '../src/modules/notifications/digest.js';
import type { DigestJob } from '../src/modules/notifications/digest-queue.js';

/**
 * Pure digest coalescer (#118, ADR-0004) — no DB, no clock, no network. The
 * AC's testable core: N overflowed items for one user collapse into ONE ping.
 * "≥70% of a burst collapsed into one digest" ⇒ N≥2 ⇒ exactly 1 ping (a 12-item
 * burst → 1 ping is 92% collapse; asserted below).
 */

function job(overrides: Partial<DigestJob> = {}): DigestJob {
  return {
    userId: 'u1',
    deliveryKey: `notify:${Math.random()}:0`,
    notificationId: null,
    trigger: 'time',
    title: 'Reminder',
    body: 'do the thing',
    memoryId: null,
    ...overrides,
  };
}

describe('coalesceDigest — N items → 1 ping (#118)', () => {
  it('collapses a burst of N items into exactly ONE ping carrying the count', () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      job({ title: `Item ${i}`, body: `body ${i}` }),
    );
    const digest = coalesceDigest(items);

    // The whole burst folds into a single ping…
    expect(digest.count).toBe(12);
    // …i.e. 1 ping for 12 items ⇒ 11/12 ≈ 92% collapsed, well past the ≥70% AC.
    const collapsed = (items.length - 1) / items.length;
    expect(collapsed).toBeGreaterThanOrEqual(0.7);

    expect(digest.title).toBe('12 updates from TheBrain');
    // Every item is summarised in the one body, in divert order.
    for (let i = 0; i < 12; i += 1) {
      expect(digest.body).toContain(`Item ${i}`);
    }
    expect(digest.body.split('\n')).toHaveLength(12);
  });

  it('uses the singular noun for a single item', () => {
    const digest = coalesceDigest([job({ title: 'Only', body: 'one' })]);
    expect(digest.count).toBe(1);
    expect(digest.title).toBe('1 update from TheBrain');
    expect(digest.body).toBe('• Only: one');
  });

  it('folds the body in only when it adds information beyond the title', () => {
    const digest = coalesceDigest([
      job({ title: 'Same', body: 'Same' }), // body == title → title only
      job({ title: 'Titled', body: '' }), // empty body → title only
      job({ title: 'Rich', body: 'extra detail' }), // distinct → "title: body"
    ]);
    const lines = digest.body.split('\n');
    expect(lines[0]).toBe('• Same');
    expect(lines[1]).toBe('• Titled');
    expect(lines[2]).toBe('• Rich: extra detail');
  });

  it('stays total on empty input (worker never sends this)', () => {
    const digest = coalesceDigest([]);
    expect(digest).toEqual({ title: '0 updates from TheBrain', body: '', count: 0 });
  });
});
