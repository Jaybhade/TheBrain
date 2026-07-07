import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * DB-backed tests for graph seed-entity derivation (#248, §05.3): the deterministic
 * substring match that feeds the γ doorway. Owner-scoped, no LLM/embedding. Gated
 * on a reachable Postgres like the other integration suites.
 */

const databaseUrl = process.env.DATABASE_URL;
async function canConnect(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  const { default: postgres } = await import('postgres');
  const probe = postgres(url, { max: 1, connect_timeout: 3 });
  try {
    await probe`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}
const dbReachable = await canConnect(databaseUrl);

describe.skipIf(!dbReachable)('graph seed-entity derivation (#248)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let repo: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let owner: string;
  let other: string;

  beforeEach(async () => {
    sql = (await import('../src/db/client.js')).sql;
    repo = (await import('../src/modules/memory/memory.repository.js')).memoryRepository;
    await sql`TRUNCATE TABLE memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    other = randomUUID();
    for (const id of [owner, other]) {
      await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${id}, ${`u-${id}@t.local`}, 'U', 'x')`;
    }
    for (const name of ['priya', 'blue bottle', 'peanuts']) {
      await sql`INSERT INTO entities (user_id, normalized_name, display_name, role) VALUES (${owner}, ${name}, ${name}, 'thing')`;
    }
    // Another user's entity that shares a name — must never leak into owner's seeds.
    await sql`INSERT INTO entities (user_id, normalized_name, display_name, role) VALUES (${other}, 'priya', 'priya', 'thing')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  it('derives the entity names that appear in the query (single + multi-word)', async () => {
    const seeds = await repo.findSeedEntities(owner, 'what did priya say at blue bottle?');
    expect(seeds.sort()).toEqual(['blue bottle', 'priya']);
  });

  it('returns [] when the query names no known entity (graph then degrades cleanly)', async () => {
    expect(await repo.findSeedEntities(owner, 'the deploy runbook lives in the wiki')).toEqual([]);
  });

  it('is owner-scoped — one user’s query never seeds from another user’s entities', async () => {
    // `other` owns only 'priya'; a query mentioning owner-only 'peanuts' yields nothing for `other`.
    expect(await repo.findSeedEntities(other, 'anything about peanuts')).toEqual([]);
    // …and `other` DOES match its own 'priya'.
    expect(await repo.findSeedEntities(other, 'priya again')).toEqual(['priya']);
  });
});
