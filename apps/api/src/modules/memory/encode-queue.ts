import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { PgBoss, type Job } from 'pg-boss';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { getEmbeddingProvider } from './embedding/index.js';
import { getLlmProvider } from './llm/index.js';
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
}
interface VoiceEncodeJob {
  memoryId: string;
  audioPath: string;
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
export function enqueueEncode(memoryId: string): void {
  void (async () => {
    try {
      const boss = await getBoss();
      await boss.send(ENCODE_QUEUE, { memoryId }, { singletonKey: memoryId });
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
export function enqueueVoiceEncode(memoryId: string, audioPath: string): void {
  void (async () => {
    try {
      const boss = await getBoss();
      await boss.send(
        VOICE_ENCODE_QUEUE,
        { memoryId, audioPath },
        { singletonKey: memoryId },
      );
    } catch (error) {
      logger.error({ err: error, memoryId, audioPath }, 'failed to enqueue voice encode');
    }
  })();
}

/**
 * Summarize stage + re-embed off the summary (#97, §04/§11). Distils `text`
 * into a structured `summary` (cheap model), records it with a bumped `version`
 * and a `provenance.history` entry (cause 'summarize'), then embeds the SUMMARY
 * — not the raw text — so the FTS source (#79) and recall reconstruction source
 * (#80) are the same field recall reads.
 *
 * Embedding cache (§12 L2): we key the embed on `sha256(summary)`. If that hash
 * equals the row's stored `content_hash`, the summary is unchanged since the
 * last embed, so we SKIP the embed call entirely (cache hit) — re-encoding an
 * unchanged capture costs no provider call and leaves the vector intact.
 * Returns whether an embed call was issued (false = cache hit), for observability.
 */
async function summarizeAndEmbed(memoryId: string, text: string): Promise<{ embedded: boolean }> {
  // Cheap-model summarize stage. The summary is the new embed source.
  const summary = await getLlmProvider().summarize(text);
  await memoryRepository.setSummaryWithProvenance(memoryId, summary);

  // §12 L2 cache key: same summary → same hash → skip the embed.
  const contentHash = createHash('sha256').update(summary).digest('hex');
  const storedHash = await memoryRepository.getContentHash(memoryId);
  if (storedHash === contentHash) {
    logger.debug({ memoryId }, 'encode: summary unchanged — skipping re-embed (cache hit)');
    return { embedded: false };
  }

  // Embed the SUMMARY (not raw text) and persist vector + hash together.
  const [vector] = await getEmbeddingProvider().embed([summary]);
  if (vector) {
    await memoryRepository.setEmbedding(memoryId, vector, contentHash);
  }
  return { embedded: true };
}

/**
 * Extraction stage (#98): pull structured `entities[]` + `tags[]` from the
 * cleaned `text` on the cheap (fast) model class and persist them. Entities are
 * typed graph-node candidates `{ key, text, role, resolved }` for the
 * associative-graph doorway (#79); tags are lowercased salient keywords. The
 * extractor is deterministic (fake) / grounded (real), so a re-encode overwrites
 * with the same values — idempotent on `memoryId`.
 */
async function extractEntitiesAndTags(memoryId: string, text: string): Promise<void> {
  const { entities, tags } = await getLlmProvider().extract(text);
  await memoryRepository.setEntitiesAndTags(memoryId, entities, tags);
}

/**
 * The encode work: advance state, summarize + embed, mark encoded. Idempotent —
 * a retry/re-run on an unchanged capture re-derives the same summary, hits the
 * content-hash cache and skips re-embedding. Exported so the encode pipeline is
 * unit-testable in-process (the worker normally runs it off pg-boss).
 */
export async function runEncode(memoryId: string): Promise<void> {
  // pending → encoding (we're now working on it).
  await memoryRepository.updateEncodeState(memoryId, 'encoding');

  const memory = await memoryRepository.findById(memoryId);
  if (!memory) return; // tombstoned or gone before encode ran — nothing to do.

  // #97: summarize off the cleaned text, then embed the summary (skipping the
  // embed when the summary is unchanged — see summarizeAndEmbed).
  await summarizeAndEmbed(memoryId, memory.text);

  // #98: extract structured entities[]/tags[] off the cleaned text — graph
  // nodes for the associative-graph doorway (#79). Runs after summarize/embed
  // and before reminder arming.
  await extractEntitiesAndTags(memoryId, memory.text);

  // #9 "one dumb rule": if this reads like an intention with a future time,
  // classify it prospective, arm the trigger, and schedule a durable reminder.
  await maybeArmReminder(memory);

  // encoding → encoded (done).
  await memoryRepository.markEncoded(memoryId);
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
async function runVoiceEncode(memoryId: string, audioPath: string): Promise<void> {
  try {
    // pending → encoding (we're now working on it).
    await memoryRepository.updateEncodeState(memoryId, 'encoding');

    // #6: transcribe the audio. Real when GROQ_API_KEY is set, else a fake.
    const transcriber = getTranscriptionProvider();
    const transcript = await transcriber.transcribe(audioPath);
    await memoryRepository.updateText(memoryId, transcript);

    const memory = await memoryRepository.findById(memoryId);
    if (!memory) return; // tombstoned before encode completed.

    // #97: summarize off the fresh transcript, then embed the summary (with the
    // same skip-re-embed cache as the text path).
    await summarizeAndEmbed(memoryId, transcript);

    // #98: extract entities[]/tags[] off the fresh transcript (same stage as the
    // text path).
    await extractEntitiesAndTags(memoryId, transcript);

    // #9 "one dumb rule": arm a reminder if the transcript reads like an
    // intention with a future time. `memory.text` is stale here (placeholder),
    // so reuse the fetched row but with the fresh transcript.
    await maybeArmReminder({ ...memory, text: transcript });

    // encoding → encoded (done).
    await memoryRepository.markEncoded(memoryId);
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
        await runEncode(job.data.memoryId);
      }
    },
  );

  await boss.work<VoiceEncodeJob>(
    VOICE_ENCODE_QUEUE,
    workOptions,
    async (jobs: Job<VoiceEncodeJob>[]) => {
      for (const job of jobs) {
        await runVoiceEncode(job.data.memoryId, job.data.audioPath);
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
