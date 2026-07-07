import type { ScoredMemory } from './retrieve.js';

/**
 * In-process LRU working-set session cache (§05.9, ADR-0007 OQ2). Caches the
 * fused candidate set for a conversation so a follow-up ask within a short TTL can
 * skip part of the doorway fan-out. This is LATENCY ONLY — the read path is
 * correct without it (a miss just re-fans-out identically), which is why it's a
 * separate, lower-priority feature per ADR-0007.
 *
 * REVISIT (ADR-0007 revisit trigger): this Map is PER-PROCESS. When the API runs
 * multi-instance, a follow-up may land on a different instance and miss — at which
 * point this moves to Redis (a shared store). Until then, per-instance is fine:
 * the worst case is a miss, which is the correct fallback.
 *
 * Time is injected (`nowMs`) so TTL/eviction are deterministically testable.
 */

/** A cached working set for one session: the fused candidates + owner + expiry. */
interface Entry {
  userId: string;
  candidates: ScoredMemory[];
  expiresAtMs: number;
}

export class WorkingSetCache {
  // Map preserves insertion order → iteration front is the least-recently-used.
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
  ) {}

  /**
   * The cached working set for `sessionId`, or null on a miss/expiry. A hit is
   * moved to the most-recently-used position; an expired entry is evicted and
   * treated as a miss.
   */
  get(sessionId: string, nowMs: number): ScoredMemory[] | null {
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    if (nowMs >= entry.expiresAtMs) {
      this.entries.delete(sessionId);
      return null;
    }
    // LRU touch: re-insert so it becomes most-recently-used.
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry.candidates;
  }

  /** Cache (or refresh) a session's working set, evicting the LRU entry if over capacity. */
  set(sessionId: string, userId: string, candidates: ScoredMemory[], nowMs: number): void {
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { userId, candidates, expiresAtMs: nowMs + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const lru = this.entries.keys().next().value;
      if (lru === undefined) break;
      this.entries.delete(lru);
    }
  }

  /**
   * Invalidate every session belonging to `userId` (§05.9: called on capture — a
   * new memory may belong in the working set, so the cached set is now stale).
   */
  invalidateUser(userId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.userId === userId) this.entries.delete(key);
    }
  }

  /** Test/reset hook. */
  clear(): void {
    this.entries.clear();
  }
}
