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
    },
  },
});
