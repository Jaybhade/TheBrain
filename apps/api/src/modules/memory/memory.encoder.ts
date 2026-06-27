import { logger } from '../../shared/logger.js';
import { getEmbeddingProvider } from './embedding/index.js';
import { memoryRepository } from './memory.repository.js';

/**
 * The async encode seam — "write is instant, thinking is async" (deep-dive § 04).
 *
 * Capture performs only the durable write and ACKs. AFTER the row is committed,
 * the controller hands the memory off here; the real transcription (#6),
 * embedding (#4) and linking never run on the request path.
 *
 * Phase 0 implementation: an in-process, fire-and-forget dispatch via
 * `queueMicrotask`. This is intentionally a SHALLOW STUB — it only walks the
 * encode state machine (`pending → encoding → encoded`) and drops a placeholder
 * summary. PRODUCTION SWAP: replace `enqueueEncode` with a durable queue
 * producer (pg-boss / NATS JetStream / Temporal) so work survives restarts and
 * can be retried; the function signature stays the same.
 */

/**
 * Tracks every in-flight encode promise so tests can drain them before tearing
 * down the DB connection. Entries are removed when the promise settles.
 */
const inFlight = new Set<Promise<void>>();

/**
 * Await all in-flight encodes. Call this in test teardown before closing the
 * DB connection to prevent CONNECTION_ENDED errors from async encode tasks that
 * were triggered by the test but haven't finished yet.
 */
export async function drainEncodes(): Promise<void> {
  await Promise.allSettled([...inFlight]);
}

/** The shallow stub encoder: advance state and set a placeholder summary. */
async function runEncode(memoryId: string): Promise<void> {
  // pending → encoding (we're now working on it).
  await memoryRepository.updateEncodeState(memoryId, 'encoding');

  // Real classification/transcription is #6 — out of scope here.
  // For now the cleaned `text` doubles as a placeholder structured summary.
  const memory = await memoryRepository.findById(memoryId);
  if (!memory) return; // tombstoned or gone before encode ran — nothing to do.

  // #4: embed the text and persist the vector in pgvector so recall (#5) can
  // do ANN search. Runs off the request path. The provider is real when an API
  // key is set, else a deterministic local fake.
  const provider = getEmbeddingProvider();
  const [vector] = await provider.embed([memory.text]);
  if (vector) {
    await memoryRepository.setEmbedding(memoryId, vector);
  }

  // encoding → encoded (done).
  await memoryRepository.markEncoded(memoryId, memory.text);
}

/**
 * Hand a freshly captured memory off to the encoder. Fire-and-forget: this MUST
 * NOT be awaited on the request path — the ACK has already been sent. Errors are
 * logged, never surfaced to the (already-responded) caller.
 */
export function enqueueEncode(memoryId: string): void {
  queueMicrotask(() => {
    const p = runEncode(memoryId).catch((error) => {
      logger.error({ err: error, memoryId }, 'encode failed');
    });
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  });
}
