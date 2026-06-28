/**
 * Capture ACK-latency metric (#73 — Phase 0 exit gate).
 *
 * The exit gate requires "ACK latency p95 < 400ms" to be *measured, not
 * asserted*. The capture handler already times its durable write; this module
 * collects those samples in a bounded in-memory reservoir and exposes a p95 so
 * the claim is inspectable via `GET /admin/stats`.
 *
 * Deliberately tiny: a process-local ring buffer, no persistence, no external
 * metrics system. That is the right altitude for a single-founder Phase 0
 * dogfood — anything more is Phase 1+.
 */

/** Bound on retained samples — keeps memory flat under sustained capture. */
export const ACK_LATENCY_BUFFER_SIZE = 1000;

/** A point-in-time summary of recent capture ACK latencies (milliseconds). */
export type AckLatencyStats = {
  count: number;
  p95: number;
  p50: number;
  max: number;
};

/**
 * Nearest-rank percentile over `samples`. `p` is a fraction in [0, 1] and is
 * clamped to that range. Pure: operates on a sorted copy, never mutates the
 * input. Returns 0 for an empty set (a defined floor, never NaN).
 */
export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, p));
  const sorted = [...samples].sort((a, b) => a - b);
  // Nearest-rank: rank = ceil(p * N), 1-indexed; p=0 → first, p=1 → last.
  const rank = Math.ceil(clamped * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

// Process-local ring buffer of recent samples. `next` is the write cursor;
// once `filled` we overwrite the oldest entry, capping memory at the bound.
const buffer: number[] = [];
let next = 0;

/** Record one capture ACK latency (milliseconds). Non-finite values ignored. */
export function recordAckLatency(ms: number): void {
  if (!Number.isFinite(ms)) return;
  if (buffer.length < ACK_LATENCY_BUFFER_SIZE) {
    buffer.push(ms);
  } else {
    buffer[next] = ms;
    next = (next + 1) % ACK_LATENCY_BUFFER_SIZE;
  }
}

/** Summarise the retained samples. Zeroed stats when nothing recorded yet. */
export function getAckLatencyStats(): AckLatencyStats {
  if (buffer.length === 0) return { count: 0, p95: 0, p50: 0, max: 0 };
  return {
    count: buffer.length,
    p95: percentile(buffer, 0.95),
    p50: percentile(buffer, 0.5),
    max: Math.max(...buffer),
  };
}

/** Test-only: clear the reservoir so cases run in isolation. */
export function __resetAckLatency(): void {
  buffer.length = 0;
  next = 0;
}
