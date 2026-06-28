import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { db, sql } from '../src/db/client.js';
import { env } from '../src/config/env.js';
import { users } from '../src/db/schema.js';
import { memoryRepository } from '../src/modules/memory/memory.repository.js';
import { buildSeedMemories, seedIdempotencyKey } from './seed-data.js';

/**
 * Dev seed (#59). Inserts a demo user and ~30 realistic memories spanning every
 * type and tier, so a fresh local stack has a believable corpus to browse.
 *
 * - Refuses to run in production (never seeds CI/prod).
 * - Idempotent: deletes the existing demo user first (cascade clears its
 *   memories + tokens), then recreates it, so a re-run yields the SAME corpus.
 * - Standalone script: must `await sql.end()` or the process hangs.
 */

const DEMO_EMAIL = 'demo@thebrain.dev';
const DEMO_PASSWORD = 'demo';
const DEMO_DISPLAY_NAME = 'Demo User';
const SALT_ROUNDS = 12;

async function seed(): Promise<void> {
  if (env.NODE_ENV === 'production') {
    console.error('refusing to seed in production');
    process.exit(1);
  }

  // Idempotency: drop any existing demo user. The FK `onDelete: 'cascade'` on
  // memories/refresh_tokens clears all of their rows too, so a re-run starts
  // from a clean slate and never hits a duplicate idempotency-key violation.
  await db.delete(users).where(eq(users.email, DEMO_EMAIL));

  // Recreate the demo user with a properly hashed password (same scheme as the
  // auth service — never store plaintext).
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, SALT_ROUNDS);
  const [user] = await db
    .insert(users)
    .values({ email: DEMO_EMAIL, displayName: DEMO_DISPLAY_NAME, passwordHash })
    .returning();

  if (!user) throw new Error('failed to create demo user');

  const fixtures = buildSeedMemories(user.id);
  for (let i = 0; i < fixtures.length; i++) {
    await memoryRepository.insert(fixtures[i]!, seedIdempotencyKey(i));
  }

  console.log(`seeded ${DEMO_EMAIL} with ${fixtures.length} memories`);
}

seed()
  .then(() => sql.end())
  .then(() => process.exit(0))
  .catch(async (error) => {
    console.error('seed failed:', error);
    await sql.end();
    process.exit(1);
  });
