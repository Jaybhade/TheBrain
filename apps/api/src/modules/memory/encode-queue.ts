import { rm } from 'node:fs/promises';
import { PgBoss, type Job } from 'pg-boss';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { getEmbeddingProvider, type EmbeddingProvider } from './embedding/index.js';
import { getTranscriptionProvider } from './transcription/index.js';
import { memoryRepository } from './memory.repository.js';
import { maybeArmReminder } from './reminder-arm.js';

/**
 * Durable encode queue (#49). Replaces the Phase-0 fire-and-forget
 * `queueMicrotask` dispatch with a Postgres-backed pg-boss queue so an encode
 * job survives a process restart/crash and is retried with backoff.
 *
 * "Write is instant, thinking is async" (deep-dive § 04): capture performs only
 * the durable row write + ACK, then enqueues a durable job here. A worker —
 * started on API boot (and in the test global-setup) — drains the queue off the
 * request path. pg-boss connects via `DATABASE_URL` and self-manages its own
 * `pgboss` schema on `start()`; no new infra or env is required.
 */

export const ENCODE_QUEUE = 'encode';
export const VOICE_ENCODE_QUEUE = 'voice-encode';

interface EncodeJob {
  memoryId: string;
  // The owner travels in the payload so the worker's row read is owner-scoped
  // (#110 user-isolation): the encoder fetches the captured row via
  // `findById(userId, memoryId)`, never an unscoped by-id lookup.
  userId: string;
}
interface VoiceEncodeJob {
  memoryId: string;
  audioPath: string;
  userId: string;
}

/**
 * Retry/backoff policy applied to both queues. A re-delivered or retried job is
 * safe because the encode work is idempotent on `memoryId` (it re-runs the
 * embed + markEncoded against the same row), and we additionally key jobs on
 * `memoryId` via `singletonKey` so a duplicate enqueue collapses to one job.
 */
const QUEUE_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
} as const;

/**
 * Worker poll cadence. pg-boss defaults to a 2s base poll; tests set this low
 * (via `ENCODE_POLL_INTERVAL_SECONDS`) so the "poll until encoded" loops see
 * jobs run promptly instead of flaking near the deadline.
 */
function pollingIntervalSeconds(): number {
  return env.ENCODE_POLL_INTERVAL_SECONDS;
}

let bossPromise: Promise<PgBoss> | null = null;

/**
 * Lazily construct + start a single pg-boss instance, started once per process.
 * It creates its own `pgboss` schema on first start and declares both queues so
 * `send()` and `work()` can address them.
 */
export async function getBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({
        connectionString: env.DATABASE_URL,
        // Keep the queue's own pool small so it never starves the app's DB pool
        // (the app/test client is `max: 10`). The worker is low-throughput.
        max: 2,
        // We don't use pg-boss cron scheduling — disable it to cut idle DB chatter.
        schedule: false,
      });
      boss.on('error', (error: unknown) => logger.error({ err: error }, 'pg-boss error'));
      await boss.start();
      await boss.createQueue(ENCODE_QUEUE, QUEUE_OPTIONS);
      await boss.createQueue(VOICE_ENCODE_QUEUE, QUEUE_OPTIONS);
      return boss;
    })();
  }
  return bossPromise;
}

/**
 * Hand a freshly captured memory off to the durable encoder. Returns once the
 * job is committed to Postgres — it MUST NOT run the encode on the request path
 * (the 202 ACK has already been sent). Keyed on `memoryId` so a duplicate
 * enqueue collapses to a single job. Errors are logged, never surfaced to the
 * (already-responded) caller.
 */
export function enqueueEncode(memoryId: string, userId: string): void {
  void (async () => {
    try {
      const boss = await getBoss();
      await boss.send(ENCODE_QUEUE, { memoryId, userId }, { singletonKey: memoryId });
    } catch (error) {
      logger.error({ err: error, memoryId }, 'failed to enqueue encode');
    }
  })();
}

/**
 * Hand a freshly uploaded audio memory off to the durable voice encoder. Same
 * contract as {@link enqueueEncode}; the temp audio path travels in the job
 * payload so the worker can transcribe then discard it.
 */
export function enqueueVoiceEncode(memoryId: string, audioPath: string, userId: string): void {
  void (async () => {
    try {
      const boss = await getBoss();
      await boss.send(
        VOICE_ENCODE_QUEUE,
        { memoryId, audioPath, userId },
        { singletonKey: memoryId },
      );
    } catch (error) {
      logger.error({ err: error, memoryId, audioPath }, 'failed to enqueue voice encode');
    }
  })();
}

/**
 * Embed a memory's text for encode — UNLESS the privacy fence (#112, ADR-0003)
 * blocks it. A private memory must never reach a third-party embedding API, so
 * with a third-party provider we skip embedding entirely; the row stays
 * recallable via the in-Postgres keyword/FTS doorway (#79) instead. A local
 * provider (the deterministic fake) embeds in-process, so private rows may be
 * embedded by it. Returns the vector to persist, or `null` when embedding was
 * skipped (private + third-party) or the provider returned nothing.
 *
 * Exported so the regression test can prove a third-party provider's `embed`
 * is NEVER called with a private memory's text (#76/#112 AC).
 */
export async function embedForEncode(
  provider: EmbeddingProvider,
  memory: { isPrivate: boolean; text: string },
): Promise<number[] | null> {
  if (memory.isPrivate && provider.isThirdParty) {
    logger.info(
      { event: 'privacy.embedding-skipped' },
      'private memory excluded from third-party embedding (privacy fence #112)',
    );
    return null;
  }
  const [vector] = await provider.embed([memory.text]);
  return vector ?? null;
}

/** The encode work: advance state, embed the text, mark encoded. Idempotent. */
async function runEncode(memoryId: string, userId: string): Promise<void> {
  // pending → encoding (we're now working on it).
  await memoryRepository.updateEncodeState(memoryId, 'encoding');

  const memory = await memoryRepository.findById(userId, memoryId);
  if (!memory) return; // tombstoned or gone before encode ran — nothing to do.

  // #4: embed the text and persist the vector in pgvector so recall (#5) can do
  // ANN search. The provider is real when an API key is set, else a fake. The
  // privacy fence (#112) skips third-party embedding for private rows.
  const provider = getEmbeddingProvider();
  const vector = await embedForEncode(provider, { isPrivate: memory.isPrivate, text: memory.text });
  if (vector) {
    await memoryRepository.setEmbedding(memoryId, vector);
  }

  // #9 "one dumb rule": if this reads like an intention with a future time,
  // classify it prospective, arm the trigger, and schedule a durable reminder.
  await maybeArmReminder(memory);

  // encoding → encoded (done). The cleaned text doubles as the placeholder
  // structured summary until #6 classification lands.
  await memoryRepository.markEncoded(memoryId, memory.text);
}

/**
 * Best-effort delete of the transient upload file. Text-only storage (#46): we
 * never persist the audio blob, so once STT has read it the file must go — even
 * on the failure path. ENOENT is ignored; any other error is logged, never
 * thrown, so cleanup can't break the encode flow.
 */
async function discardAudio(audioPath: string, memoryId: string): Promise<void> {
  try {
    await rm(audioPath, { force: true });
  } catch (error) {
    logger.warn({ err: error, memoryId, audioPath }, 'failed to discard temp audio');
  }
}

/**
 * Voice encode work (#6): transcribe the uploaded audio, update the memory
 * text, then run the same embed + markEncoded flow as text capture. The temp
 * upload is read by STT and then deleted in a `finally` — cleaned up even when
 * STT fails (text-only storage, #46). Idempotent on `memoryId`.
 */
async function runVoiceEncode(memoryId: string, audioPath: string, userId: string): Promise<void> {
  try {
    // pending → encoding (we're now working on it).
    await memoryRepository.updateEncodeState(memoryId, 'encoding');

    // #6: transcribe the audio. Real when GROQ_API_KEY is set, else a fake.
    const transcriber = getTranscriptionProvider();
    const transcript = await transcriber.transcribe(audioPath);
    await memoryRepository.updateText(memoryId, transcript);

    const memory = await memoryRepository.findById(userId, memoryId);
    if (!memory) return; // tombstoned before encode completed.

    // Privacy fence (#112): skip third-party embedding for private rows. The
    // fresh transcript is the text to embed (memory.text is still the placeholder).
    const provider = getEmbeddingProvider();
    const vector = await embedForEncode(provider, { isPrivate: memory.isPrivate, text: transcript });
    if (vector) {
      await memoryRepository.setEmbedding(memoryId, vector);
    }

    // #9 "one dumb rule": arm a reminder if the transcript reads like an
    // intention with a future time. `memory.text` is stale here (placeholder),
    // so reuse the fetched row but with the fresh transcript.
    await maybeArmReminder({ ...memory, text: transcript });

    // encoding → encoded (done).
    await memoryRepository.markEncoded(memoryId, transcript);
  } finally {
    // Discard the temp audio whether STT succeeded or threw — we keep only the
    // transcript, never the blob.
    await discardAudio(audioPath, memoryId);
  }
}

let workerStarted = false;

/**
 * Register the encode workers against the running pg-boss instance so the
 * process drains the durable queues. Idempotent: calling it more than once is a
 * no-op. The worker handler receives a batch (array) of jobs; we process each.
 *
 * On a job error pg-boss retries it (up to `retryLimit`, with backoff). We do
 * NOT mark the row `failed` — leaving it `encoding` lets a retry pick it up
 * without losing the durable capture; only an exhausted job lands in failed
 * pg-boss state.
 */
export async function startEncodeWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  const boss = await getBoss();
  const workOptions = { pollingIntervalSeconds: pollingIntervalSeconds() };

  await boss.work<EncodeJob>(
    ENCODE_QUEUE,
    workOptions,
    async (jobs: Job<EncodeJob>[]) => {
      for (const job of jobs) {
        await runEncode(job.data.memoryId, job.data.userId);
      }
    },
  );

  await boss.work<VoiceEncodeJob>(
    VOICE_ENCODE_QUEUE,
    workOptions,
    async (jobs: Job<VoiceEncodeJob>[]) => {
      for (const job of jobs) {
        await runVoiceEncode(job.data.memoryId, job.data.audioPath, job.data.userId);
      }
    },
  );

  logger.info('encode queue worker started');
}

/**
 * Gracefully stop pg-boss (drains/cancels workers, closes its pool). Call on
 * SIGINT/SIGTERM and in test teardown so vitest exits cleanly with no orphaned
 * handles. Replaces the Phase-0 `drainEncodes()` hack — durability now lives in
 * Postgres, so there is nothing in-process to await.
 */
export async function stopEncodeQueue(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  workerStarted = false;

  // pg-boss `stop()` returns before shutdown completes; the connection pool
  // (and its maintenance timers) is only torn down when the `stopped` event
  // fires. Await that so vitest exits with no orphaned handles. A short
  // fallback guards against the event never arriving.
  const stopped = new Promise<void>((resolve) => {
    boss.once('stopped', () => resolve());
    setTimeout(resolve, 5_000).unref();
  });
  // graceful:true lets an in-flight encode finish before the worker stops (clean
  // SIGTERM); close:true tears down the connection pool so no socket/timer
  // outlives the process.
  await boss
    .stop({ graceful: true, close: true })
    .catch((error: unknown) => logger.warn({ err: error }, 'error stopping pg-boss'));
  await stopped;
}
