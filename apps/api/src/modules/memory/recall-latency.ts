import { percentile } from './ack-latency.js';

/**
 * Synchronous recall-latency metric (#308 — Phase-1 §13.2 exit criterion 2).
 *
 * §13.2 criterion 2 has two halves: ">70% corpus demoted" (already measured as
 * `pctWarmOrCooler`) and "HOT recall sub-200ms" — measured HERE. This module
 * mirrors the blessed capture ACK-latency reservoir (`ack-latency.ts`, #73): a
 * bounded process-local ring buffer of recent samples exposing a p95, so the
 * sub-200ms claim is inspectable via `GET /admin/stats` rather than asserted.
 *
 * The sample is the SYNCHRONOUS recall retrieval latency: embed → doorway
 * fan-out → RRF fusion → rerank (everything up to `retrieveCandidates`
 * returning). The strong-model grounded-reconstruction step and the async
 * recall-rewrite are DELIBERATELY EXCLUDED — they are per-query LLM work, not
 * the "did the memory come back fast" signal the exit gate judges.
 *
 * The percentile helper is imported from `ack-latency.ts` (already exported) — a
 * single nearest-rank implementation, not a duplicate. Deliberately tiny: a
 * process-local reservoir, no persistence, no external metrics system.
 */

/** Bound on retained samples — keeps memory flat under sustained recall. */
export const RECALL_LATENCY_BUFFER_SIZE = 1000;

/** A point-in-time summary of recent recall retrieval latencies (milliseconds). */
export type RecallLatencyStats = {
  count: number;
  p95: number;
  p50: number;
  max: number;
};

// Process-local ring buffer of recent samples. `next` is the write cursor;
// once filled we overwrite the oldest entry, capping memory at the bound.
const buffer: number[] = [];
let next = 0;

/** Record one recall retrieval latency (milliseconds). Non-finite values ignored. */
export function recordRecallLatency(ms: number): void {
  if (!Number.isFinite(ms)) return;
  if (buffer.length < RECALL_LATENCY_BUFFER_SIZE) {
    buffer.push(ms);
  } else {
    buffer[next] = ms;
    next = (next + 1) % RECALL_LATENCY_BUFFER_SIZE;
  }
}

/** Summarise the retained samples. Zeroed stats when nothing recorded yet. */
export function getRecallLatencyStats(): RecallLatencyStats {
  if (buffer.length === 0) return { count: 0, p95: 0, p50: 0, max: 0 };
  return {
    count: buffer.length,
    p95: percentile(buffer, 0.95),
    p50: percentile(buffer, 0.5),
    max: Math.max(...buffer),
  };
}

/** Test-only: clear the reservoir so cases run in isolation. */
export function __resetRecallLatency(): void {
  buffer.length = 0;
  next = 0;
}
