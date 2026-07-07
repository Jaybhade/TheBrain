import type { Memory } from '@thebrain/types';
import { describe, expect, it } from 'vitest';
import type { ScoredMemory } from './retrieve.js';
import { WorkingSetCache } from './working-set-cache.js';

/** Unit tests for the §05.9 working-set session cache (#206) — clock injected. */

function set(id: string): ScoredMemory[] {
  return [{ memory: { id } as Memory, score: 1 }];
}

describe('WorkingSetCache', () => {
  it('returns a cached set within TTL and null after it expires', () => {
    const c = new WorkingSetCache(10, 1000);
    c.set('s1', 'u1', set('a'), 0);
    expect(c.get('s1', 500)).toEqual(set('a')); // within TTL
    expect(c.get('s1', 1000)).toBeNull(); // at/after expiry → miss
    expect(c.get('s1', 1500)).toBeNull(); // evicted on the expiry read
  });

  it('is a miss for an unknown session', () => {
    expect(new WorkingSetCache(10, 1000).get('nope', 0)).toBeNull();
  });

  it('evicts the least-recently-used entry past capacity', () => {
    const c = new WorkingSetCache(2, 10_000);
    c.set('s1', 'u1', set('a'), 0);
    c.set('s2', 'u1', set('b'), 0);
    c.get('s1', 1); // touch s1 → s2 is now LRU
    c.set('s3', 'u1', set('c'), 1); // over capacity → evict s2
    expect(c.get('s1', 2)).not.toBeNull();
    expect(c.get('s3', 2)).not.toBeNull();
    expect(c.get('s2', 2)).toBeNull(); // evicted
  });

  it('invalidates all sessions for a user, leaving others intact', () => {
    const c = new WorkingSetCache(10, 10_000);
    c.set('s1', 'u1', set('a'), 0);
    c.set('s2', 'u1', set('b'), 0);
    c.set('s3', 'u2', set('c'), 0);
    c.invalidateUser('u1');
    expect(c.get('s1', 1)).toBeNull();
    expect(c.get('s2', 1)).toBeNull();
    expect(c.get('s3', 1)).not.toBeNull(); // other user's session survives
  });
});
