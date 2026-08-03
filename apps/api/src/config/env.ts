import 'dotenv/config';
import { z } from 'zod';

/**
 * A boolean read from an environment variable, where the value is always a
 * string. Only the listed spellings are accepted; anything else is a hard parse
 * error rather than a silent guess.
 *
 * Deliberately NOT `z.coerce.boolean()`, which is `Boolean(value)` and therefore
 * true for EVERY non-empty string — `=false`, `=0` and `=no` would all mean true
 * (#325). On a security gate that inverts the operator's intent silently.
 */
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off', '']);

export const envBoolean = z
  .string()
  .transform((raw, ctx) => {
    const value = raw.trim().toLowerCase();
    if (TRUE_VALUES.has(value)) return true;
    if (FALSE_VALUES.has(value)) return false;
    ctx.addIssue({
      code: 'custom',
      message: `expected one of ${[...TRUE_VALUES, ...FALSE_VALUES].filter(Boolean).join(', ')} — got "${raw}"`,
    });
    return z.NEVER;
  })
  .pipe(z.boolean());

/**
 * Environment is validated once at boot. Importing `env` anywhere guarantees
 * a fully-typed, present-and-correct configuration or a hard fail on startup.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),

  DATABASE_URL: z.string().url(),

  JWT_ACCESS_SECRET: z.string().min(8),
  JWT_REFRESH_SECRET: z.string().min(8),
  JWT_ACCESS_TTL: z.coerce.number().int().positive().default(900),
  JWT_REFRESH_TTL: z.coerce.number().int().positive().default(1_209_600),

  // Embeddings (#4). All optional: with no key set, the encoder falls back to
  // a deterministic local FakeEmbeddingProvider so dev/CI/tests run offline.
  VOYAGE_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  // Force a specific provider; otherwise the factory infers from which key is set.
  EMBEDDING_PROVIDER: z.enum(['voyage', 'openai', 'ollama', 'fake']).optional(),
  // Local Ollama (OpenAI-compatible surface). On-box by default, so a loopback
  // base URL keeps `isThirdParty=false` and the §2.2 privacy fence lets private
  // memories through; a NON-loopback URL is treated as third-party (fence on).
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434/v1'),
  // Must emit vectors of EMBEDDING_DIM width (mxbai-embed-large = 1024).
  OLLAMA_EMBEDDING_MODEL: z.string().default('mxbai-embed-large'),
  OLLAMA_LLM_MODEL: z.string().default('gemma3:4b'),
  // Vector width. Must match the `embedding vector(1024)` column for now.
  EMBEDDING_DIM: z.coerce.number().int().positive().default(1024),

  // Cross-encoder reranker (#142, §05.4). Optional: with no key set the recall
  // read path falls back to a deterministic FakeRerankProvider so dev/CI/tests
  // run offline — and the RRF + δ·heat baseline still orders sanely. The hosted
  // reranker (Voyage `rerank-2`) reuses VOYAGE_API_KEY. Force a specific provider
  // here; otherwise the factory infers from VOYAGE_API_KEY.
  RERANK_PROVIDER: z.enum(['voyage', 'fake']).optional(),

  // Recall LLM (#5). Optional: with no key set, the Recall agent falls back to
  // a deterministic local FakeLlmProvider so dev/CI/tests run offline.
  ANTHROPIC_API_KEY: z.string().optional(),
  // OpenAI chat/SLM model for recall (#48). Used when the OpenAI LLM provider is
  // active; defaults to gpt-4o-mini in the factory when unset.
  OPENAI_LLM_MODEL: z.string().optional(),
  // Force a specific provider; otherwise the factory infers from the key.
  LLM_PROVIDER: z.enum(['claude', 'openai', 'ollama', 'fake']).optional(),

  // Voice capture / STT (#6). All optional: with no key set, the encoder falls
  // back to a deterministic FakeTranscriptionProvider so dev/CI/tests run offline.
  GROQ_API_KEY: z.string().optional(),
  // Force a specific provider; otherwise the factory infers from GROQ_API_KEY.
  TRANSCRIPTION_PROVIDER: z.enum(['groq', 'fake']).optional(),
  // Transient scratch dir for the multipart upload only (created on startup if
  // absent). The audio is read by STT then deleted — nothing is persisted to
  // object storage (text-only storage, #46).
  UPLOAD_DIR: z.string().default('/tmp/thebrain-uploads'),

  // Durable encode queue (#49, pg-boss). Worker poll cadence in seconds. pg-boss
  // defaults to 2s; tests set this low so the "poll until encoded" loops see
  // jobs run promptly. Connects via DATABASE_URL — no other queue env needed.
  ENCODE_POLL_INTERVAL_SECONDS: z.coerce.number().positive().default(2),

  // Reminders worker (#9, pg-boss). Same role as the encode poll cadence but for
  // the `reminders` queue. Tests set this low so a near-future reminder fires
  // promptly. pg-boss requires >= 0.5s.
  REMINDER_POLL_INTERVAL_SECONDS: z.coerce.number().positive().default(2),

  // Soft-delete purge (#111, ADR-0003). Retention window in DAYS: the audited
  // purge job hard-deletes ONLY tombstones whose `deleted_at` is older than
  // this. Default 30 days — a sane reversibility window before permanent loss.
  PURGE_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  // The purge job's cron cadence (pg-boss schedule). Default: daily at 03:00.
  // Disabled in tests (the worker isn't scheduled there); the selection logic
  // is exercised directly via `runPurge({ now, retentionDays })`.
  PURGE_SCHEDULE_CRON: z.string().default('0 3 * * *'),

  // Scheduled heat recompute + re-tier job (#132, ADR-0003 §06.4). Per-tier
  // staleness budgets: how stale each tier's `heat` may get before the job
  // recomputes it (hot reconciled often, cold/frozen rarely). A row is a
  // candidate when `heat_at` is older than its tier's budget. Defaults follow
  // the §06.4 cadence intent; the recompute logic is exercised directly via
  // `runHeatRecompute({ now })` with a fixed clock, and tests set these LOW so a
  // seeded old timestamp is stale under the injected `now`.
  HEAT_RECOMPUTE_HOT_HOURS: z.coerce.number().positive().default(6),
  HEAT_RECOMPUTE_WARM_HOURS: z.coerce.number().positive().default(24),
  HEAT_RECOMPUTE_COOL_DAYS: z.coerce.number().positive().default(7),
  HEAT_RECOMPUTE_COLD_DAYS: z.coerce.number().positive().default(30),
  // The recompute job's cron cadence (pg-boss schedule). Default: hourly. Like
  // PURGE, disabled in tests (the selection/recompute is exercised directly).
  HEAT_RECOMPUTE_SCHEDULE_CRON: z.string().default('0 * * * *'),

  // Nightly consolidation (#197, ADR-0008 §08.3). The scheduler fires on this
  // cron (default hourly) and enqueues a night for each user whose LOCAL time is
  // currently CONSOLIDATION_LOCAL_HOUR (~03:00 by default), keyed
  // `consolidate:<user>:<local-date>` so it runs at most once per user per night.
  // Like the other scheduled jobs, disabled in tests (the workflow is exercised
  // directly via `runConsolidationForUserNight` with injected deps + a fixed clock).
  CONSOLIDATION_SCHEDULE_CRON: z.string().default('0 * * * *'),
  CONSOLIDATION_LOCAL_HOUR: z.coerce.number().int().min(0).max(23).default(3),

  // Versioned re-encode backfill (#103, §04). When the deployed
  // CURRENT_ENCODER_VERSION moves ahead of a row's stamp, this job re-runs the
  // encode pipeline over `encoder_version < current` rows in bounded batches, so a
  // classifier/summary improvement propagates across the existing corpus. Like the
  // other scheduled jobs it runs on a pg-boss cron (default hourly) and is
  // exercised directly in tests via `runEncoderBackfill({ now })`. The batch size
  // caps rows re-encoded per chunk so one firing never runs unbounded.
  ENCODER_BACKFILL_SCHEDULE_CRON: z.string().default('0 * * * *'),
  ENCODER_BACKFILL_BATCH_SIZE: z.coerce.number().int().positive().default(100),

  // Push delivery (#9, Expo Push). Optional: with no key set, delivery falls
  // back to a deterministic FakePushSender that records sends in-process so
  // dev/CI/tests assert delivery without network. Set EXPO_ACCESS_TOKEN to
  // authenticate (optional for Expo) and PUSH_PROVIDER=expo to force the real
  // sender; otherwise the factory infers (expo when a token is present, else fake).
  EXPO_ACCESS_TOKEN: z.string().optional(),
  PUSH_PROVIDER: z.enum(['expo', 'fake']).optional(),

  // Langfuse v3 self-hosted observability (#320). ALL optional: with no keys
  // set, tracing is a no-op — dev/CI/tests never emit and never need a server.
  // Tracing is enabled only when BOTH keys are present.
  LANGFUSE_BASE_URL: z.string().url().default('http://localhost:3002'),
  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  // §2.2 escape hatch. Trace payloads (prompts/completions = memory text) are
  // sent ONLY to a loopback host. Set true to allow full payloads to a remote
  // Langfuse — an explicit, auditable opt-in; otherwise a non-loopback host
  // degrades to metadata-only (model, tokens, cost, latency) rather than
  // silently shipping memory text off-box (failure mode M9).
  //
  // NOT `z.coerce.boolean()` (#325): that is `Boolean(string)`, so every
  // non-empty value is true — `=false`, `=0` and `=no` would all ENABLE remote
  // payloads. An operator writing `=false` to turn the escape hatch off would
  // have turned it on, silently, on a security gate.
  LANGFUSE_ALLOW_REMOTE_PAYLOADS: envBoolean.default(false),
});

/**
 * Render a zod env error as a human-readable, one-line-per-var list so a missing
 * or misspelled variable is obvious at startup instead of crashing deep in a
 * request later. Pure (no process exit) so it can be unit-tested.
 */
export function formatEnvError(error: z.ZodError): string {
  const lines = error.issues
    .map((issue) => `  • ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .sort();
  return (
    '❌ Invalid environment configuration — fix these and restart:\n' +
    `${lines.join('\n')}\n\n` +
    'See apps/api/.env.example for the expected variables.'
  );
}

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(formatEnvError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
