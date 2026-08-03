import { and, eq, inArray } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { db, sql } from '../db/client.js';
import { env } from '../config/env.js';
import { memories, users } from '../db/schema.js';
import { memoryRepository } from '../modules/memory/memory.repository.js';
import { DEMO_CREDENTIALS, resolveSeedRole } from './seed-credentials.js';
import { buildSyntheticCorpus, corpusIdempotencyKey } from './synthetic-corpus.js';

/**
 * DEV loader for the synthetic-persona corpus (#86). Inserts a large, coherent
 * body of fake memories for ONE synthetic owner via the memory repository (never
 * raw SQL for the memory rows — invariant §2.1), so a fresh local stack has a
 * realistic corpus to debug recall / search / heat / graph / consolidation
 * against. The pure, deterministic generator lives in `synthetic-corpus.ts`.
 *
 * - Refuses to run in production (never seeds CI/prod) — reuses #59's guard.
 * - Idempotent: deletes THIS corpus's rows for the demo user first (matched by
 *   the deterministic ids/idempotency keys the generator produces), then
 *   re-inserts, so a re-run yields the SAME corpus and never duplicates it.
 * - Owner-scoped: every row carries the demo user's id.
 * - Standalone script: must `await sql.end()` or the process hangs.
 * - NOT wired into the request/boot path.
 *
 * Run it:
 *   pnpm --filter @thebrain/api seed:persona
 *   # or against a specific user:
 *   pnpm --filter @thebrain/api seed:persona -- --user <uuid>
 */

// Shared with `scripts/seed.ts` so both paths mint the SAME demo account — and so
// the password stays >= 8 chars, i.e. reproducible via POST /auth/register (#315
// finding 7). This script used to hardcode the literal `demo`, 4 chars, which
// `registerRequestSchema` rejects.
const { email: DEMO_EMAIL, password: DEMO_PASSWORD, displayName: DEMO_DISPLAY_NAME } =
  DEMO_CREDENTIALS;
const SALT_ROUNDS = 12;

/** Parse `--user <uuid>` from argv; returns null if absent. */
function parseUserArg(argv: readonly string[]): string | null {
  const i = argv.indexOf('--user');
  if (i === -1) return null;
  const value = argv[i + 1];
  if (!value) throw new Error('--user requires a uuid argument');
  return value;
}

/** Ensure the demo user exists (idempotent by email); return its id. */
async function ensureDemoUser(): Promise<string> {
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, DEMO_EMAIL));
  if (existing[0]) return existing[0].id;

  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, SALT_ROUNDS);
  const [user] = await db
    .insert(users)
    .values({
      email: DEMO_EMAIL,
      displayName: DEMO_DISPLAY_NAME,
      passwordHash,
      role: resolveSeedRole(process.env.SEED_ROLE),
    })
    .returning({ id: users.id });
  if (!user) throw new Error('failed to create demo user');
  return user.id;
}

async function seedSynthetic(): Promise<void> {
  if (env.NODE_ENV === 'production') {
    console.error('refusing to seed synthetic corpus in production');
    process.exit(1);
  }

  const userArg = parseUserArg(process.argv.slice(2));
  const userId = userArg ?? (await ensureDemoUser());

  const corpus = buildSyntheticCorpus({ userId });

  // Idempotency: delete exactly this corpus's rows for this user (by their
  // deterministic ids), scoped to the owner, before re-inserting. This never
  // touches the user's other memories or another user's data.
  const ids = corpus.map((m) => m.id);
  await db.delete(memories).where(and(eq(memories.userId, userId), inArray(memories.id, ids)));

  for (let i = 0; i < corpus.length; i++) {
    await memoryRepository.insert(corpus[i]!, corpusIdempotencyKey(i));
  }

  console.log(`seeded synthetic corpus: ${corpus.length} memories for user ${userId}`);
}

seedSynthetic()
  .then(() => sql.end())
  .then(() => process.exit(0))
  .catch(async (error) => {
    console.error('synthetic seed failed:', error);
    await sql.end();
    process.exit(1);
  });
