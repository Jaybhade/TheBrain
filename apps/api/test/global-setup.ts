import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { config as loadEnv } from 'dotenv';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { deriveTestDatabaseUrl } from './db-url.js';

/**
 * Vitest globalSetup for the API integration suite (runs once, in the main
 * process — so it loads .env itself rather than relying on the worker env).
 *
 * - Skips entirely when no DATABASE_URL is configured (the suites also skip,
 *   so `pnpm test` stays green where no DB is present).
 * - Creates the dedicated `*_test` database if it does not exist.
 * - Runs the Drizzle migrations against it so the schema is ready.
 *
 * If the server is unreachable we swallow the error and return — the suites
 * do their own connectivity check and skip, keeping CI/local green.
 */
export default async function setup(): Promise<void | (() => Promise<void>)> {
  loadEnv();

  const baseDatabaseUrl = process.env.DATABASE_URL;
  if (!baseDatabaseUrl) return;

  const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? deriveTestDatabaseUrl(baseDatabaseUrl);
  const targetDbName = new URL(testDatabaseUrl).pathname.replace(/^\//, '');

  // 1. Ensure the test database exists (connect to the server's default db).
  const admin = postgres(baseDatabaseUrl, { max: 1, onnotice: () => {} });
  try {
    const existing = await admin`SELECT 1 FROM pg_database WHERE datname = ${targetDbName}`;
    if (existing.length === 0) {
      await admin.unsafe(`CREATE DATABASE "${targetDbName}"`);
    }
  } catch {
    // Server unreachable (e.g. no local Postgres) — suites will skip.
    await admin.end({ timeout: 1 }).catch(() => {});
    return;
  }
  await admin.end({ timeout: 5 }).catch(() => {});

  // 2. Run migrations against the test database.
  const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), '../drizzle');
  const sql = postgres(testDatabaseUrl, { max: 1 });
  const db = drizzle(sql);
  try {
    await migrate(db, { migrationsFolder });
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }

  // 3. Start the durable encode worker (#49) against the TEST database so the
  // integration suite's "poll until encoded" loops are actually drained. The
  // suite runs in a separate vitest worker process, but it enqueues into the
  // same Postgres `pgboss` schema this worker consumes from. pg-boss reads
  // `env.DATABASE_URL` at construction, so point it (and the providers, kept
  // hermetic like vitest.config) at the test DB before importing the module.
  // A low poll interval keeps jobs prompt; pg-boss requires >= 0.5s.
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.NODE_ENV = 'test';
  process.env.EMBEDDING_PROVIDER = 'fake';
  process.env.LLM_PROVIDER = 'fake';
  process.env.TRANSCRIPTION_PROVIDER = 'fake';
  process.env.PUSH_PROVIDER = 'fake';
  process.env.ENCODE_POLL_INTERVAL_SECONDS ??= '0.5';
  process.env.REMINDER_POLL_INTERVAL_SECONDS ??= '0.5';

  const { startEncodeWorker, stopEncodeQueue } = await import(
    '../src/modules/memory/encode-queue.js'
  );
  await startEncodeWorker();

  // Reminders worker (#9): runs in this global-setup process against the TEST
  // DB so the integration suite's near-future reminder fires and the worker
  // creates the notification row + records a FakePushSender send.
  const { startRemindersWorker } = await import('../src/modules/notifications/reminders-queue.js');
  await startRemindersWorker();

  // Digest-flush worker (#118): runs here against the TEST DB so the integration
  // suite's burst of diverted items drains + coalesces into one morning ping.
  const { startDigestWorker } = await import(
    '../src/modules/notifications/digest-flush-queue.js'
  );
  await startDigestWorker();

  // Vitest teardown: stop pg-boss so no open handles outlive the run.
  return async () => {
    await stopEncodeQueue();
  };
}
