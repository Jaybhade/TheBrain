import 'dotenv/config';
import { z } from 'zod';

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
  EMBEDDING_PROVIDER: z.enum(['voyage', 'openai', 'fake']).optional(),
  // Vector width. Must match the `embedding vector(1024)` column for now.
  EMBEDDING_DIM: z.coerce.number().int().positive().default(1024),

  // Recall LLM (#5). Optional: with no key set, the Recall agent falls back to
  // a deterministic local FakeLlmProvider so dev/CI/tests run offline.
  ANTHROPIC_API_KEY: z.string().optional(),
  // OpenAI chat/SLM model for recall (#48). Used when the OpenAI LLM provider is
  // active; defaults to gpt-4o-mini in the factory when unset.
  OPENAI_LLM_MODEL: z.string().optional(),
  // Force a specific provider; otherwise the factory infers from the key.
  LLM_PROVIDER: z.enum(['claude', 'openai', 'fake']).optional(),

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

  // Audited purge job (#111, pg-boss). Tombstones (soft-deleted memories) become
  // eligible for a hard delete only after this retention window — the reversible
  // grace period during which a delete can still be undone/audited. Default 30d.
  PURGE_RETENTION_DAYS: z.coerce.number().nonnegative().default(30),
  // How often the purge job re-runs. It self-reschedules via pg-boss `startAfter`
  // (no cron scheduler), so this is the gap between sweeps. Default 1h; tests set
  // it low. pg-boss requires >= 0.5s for the worker poll.
  PURGE_INTERVAL_SECONDS: z.coerce.number().positive().default(3600),

  // Push delivery (#9, Expo Push). Optional: with no key set, delivery falls
  // back to a deterministic FakePushSender that records sends in-process so
  // dev/CI/tests assert delivery without network. Set EXPO_ACCESS_TOKEN to
  // authenticate (optional for Expo) and PUSH_PROVIDER=expo to force the real
  // sender; otherwise the factory infers (expo when a token is present, else fake).
  EXPO_ACCESS_TOKEN: z.string().optional(),
  PUSH_PROVIDER: z.enum(['expo', 'fake']).optional(),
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
