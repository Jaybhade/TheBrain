import { config as loadEnv } from 'dotenv';
import { defineConfig } from 'vitest/config';
import { deriveTestDatabaseUrl } from './test/db-url.js';

// Load apps/api/.env so DATABASE_URL / JWT secrets are available, then point
// the integration suite at a dedicated `*_test` database (never the dev DB).
loadEnv();

const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const testDatabaseUrl = process.env.TEST_DATABASE_URL
  ? process.env.TEST_DATABASE_URL
  : base
    ? deriveTestDatabaseUrl(base)
    : undefined;

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['./test/global-setup.ts'],
    // Run files serially to avoid cross-file TRUNCATE races on the shared DB.
    fileParallelism: false,
    // The durable encode worker (#49) runs in the global-setup process and
    // drains via pg-boss polling, so the "poll until encoded" loops can take a
    // few poll cycles. Give tests headroom over their internal 10s deadlines so
    // a slow poll doesn't trip the per-test timeout first.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    env: {
      NODE_ENV: 'test',
      ...(testDatabaseUrl ? { DATABASE_URL: testDatabaseUrl } : {}),
      // Tests must be hermetic + offline regardless of the developer's local
      // .env: pin every AI provider to its deterministic fake so a real
      // EMBEDDING_PROVIDER=openai / API key never makes the suite hit the
      // network or break the fake-embedding determinism assertions.
      EMBEDDING_PROVIDER: 'fake',
      LLM_PROVIDER: 'fake',
      TRANSCRIPTION_PROVIDER: 'fake',
      // Langfuse is keyed off the PRESENCE of both keys, so a developer with a
      // local Langfuse in `.env` would otherwise have the suite build a real
      // client and ship traces of test data into it (#325). Blank them: tracing
      // is a no-op in tests, and the gating is asserted with injected config +
      // a stubbed client instead.
      LANGFUSE_PUBLIC_KEY: '',
      LANGFUSE_SECRET_KEY: '',
    },
  },
});
