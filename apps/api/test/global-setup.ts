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
export default async function setup(): Promise<void> {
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
}
