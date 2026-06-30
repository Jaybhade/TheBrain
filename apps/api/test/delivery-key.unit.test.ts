import { describe, it, expect } from 'vitest';
import { deliveryKey } from '../src/modules/notifications/delivery-key.js';

/**
 * The idempotent delivery key (#114, ADR-0004) — pure, no DB. Keying every push
 * `notify:{object_id}:{lead_index}` is what lets the pipeline treat a retry /
 * multi-lead re-fire as a no-op (the persistent dedup keys off this string).
 */
describe('deliveryKey — notify:{object_id}:{lead_index}', () => {
  it('builds the canonical key for the single fire (lead 0)', () => {
    expect(deliveryKey('mem-123', 0)).toBe('notify:mem-123:0');
  });

  it('encodes the lead index so multi-lead timers (#115) get distinct keys', () => {
    expect(deliveryKey('mem-123', 1)).toBe('notify:mem-123:1');
    expect(deliveryKey('mem-123', 3)).toBe('notify:mem-123:3');
    // Same object, different lead → different key (no false dedup across leads).
    expect(deliveryKey('mem-123', 0)).not.toBe(deliveryKey('mem-123', 1));
  });

  it('is stable for the same (object, lead) — the retry/dedup invariant', () => {
    expect(deliveryKey('mem-abc', 2)).toBe(deliveryKey('mem-abc', 2));
  });
});
