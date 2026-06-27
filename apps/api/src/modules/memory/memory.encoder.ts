import { rm } from 'node:fs/promises';
import { logger } from '../../shared/logger.js';
import { getEmbeddingProvider } from './embedding/index.js';
import { getTranscriptionProvider } from './transcription/index.js';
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

/**
 * Best-effort delete of the transient upload file. Text-only storage (#46): we
 * never persist the audio blob, so once STT has read it the file must go —
 * even on the failure path. ENOENT (already gone) is ignored; any other error
 * is logged, never thrown, so cleanup can't break the encode flow.
 */
async function discardAudio(audioPath: string, memoryId: string): Promise<void> {
  try {
    await rm(audioPath, { force: true });
  } catch (error) {
    logger.warn({ err: error, memoryId, audioPath }, 'failed to discard temp audio');
  }
}

/**
 * Voice encode pipeline (#6): transcribe the uploaded audio, update the memory
 * text, then run the same embed + markEncoded flow as text capture.
 *
 * Text-only storage (#46): the audio blob is NEVER persisted. The transient
 * upload is read by STT and then deleted in a `finally` — so it is cleaned up
 * even when STT fails. `rawRef` stays null (reserved for when object storage
 * returns).
 *
 * Runs entirely off the request path (fire-and-forget via enqueueVoiceEncode).
 * If STT fails the row is left in `encoding` so a future retry can pick it up.
 */
async function runVoiceEncode(memoryId: string, audioPath: string): Promise<void> {
  try {
    // pending → encoding (we're now working on it).
    await memoryRepository.updateEncodeState(memoryId, 'encoding');

    // #6: transcribe the audio. The provider is real when GROQ_API_KEY is set,
    // else a deterministic local fake so dev/CI/tests run offline.
    const transcriber = getTranscriptionProvider();
    const transcript = await transcriber.transcribe(audioPath);
    await memoryRepository.updateText(memoryId, transcript);

    // Re-fetch to get the updated text (same pattern as runEncode).
    const memory = await memoryRepository.findById(memoryId);
    if (!memory) return; // tombstoned before encode completed.

    // Embed the transcript and persist the vector.
    const provider = getEmbeddingProvider();
    const [vector] = await provider.embed([transcript]);
    if (vector) {
      await memoryRepository.setEmbedding(memoryId, vector);
    }

    // encoding → encoded (done).
    await memoryRepository.markEncoded(memoryId, transcript);
  } finally {
    // Discard the temp audio whether STT succeeded or threw — we keep only the
    // transcript, never the blob.
    await discardAudio(audioPath, memoryId);
  }
}

/**
 * Hand a freshly uploaded audio memory off to the voice encoder. Fire-and-forget:
 * this MUST NOT be awaited on the request path — the ACK has already been sent.
 * On STT error the row stays in `encoding` (not `failed`) so a retry can pick it
 * up without losing the durable capture.
 */
export function enqueueVoiceEncode(memoryId: string, audioPath: string): void {
  queueMicrotask(() => {
    const p = runVoiceEncode(memoryId, audioPath).catch((error) => {
      logger.error({ err: error, memoryId, audioPath }, 'voice encode failed');
      // Intentionally NOT marking encodeState as failed — leave it as 'encoding'
      // so a retry job (pg-boss / Temporal) can pick it up when the real queue
      // replaces this in-process stub.
    });
    // Register in the SAME in-flight set as text encodes so test teardown's
    // drainEncodes() awaits the voice pipeline too — otherwise the STT path
    // races the DB close and reintroduces the CONNECTION_ENDED noise (#45).
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  });
}
