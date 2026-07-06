import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * J2 abstraction roll-up — DB-backed behaviour (#199, ADR-0008 §08.6). Proves a
 * run of recurring episodics rolls up into ONE derived semantic object whose
 * `derived_from` cites all sources; the sources stay ACTIVE and recallable; the
 * derived object is embedded + graph-linked; and a re-run is idempotent (the
 * already-rolled-up sources are excluded, so nothing new is created). DB-gated
 * like the other integration suites.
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

function vec(dim: number): string {
  const parts = new Array(1024).fill('0');
  parts[dim] = '1';
  return `[${parts.join(',')}]`;
}

describe.skipIf(!dbReachable)('J2 abstraction roll-up (#199)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ2: typeof import('../src/modules/memory/consolidation/j2.js')['runJ2'];
  let owner: string;
  const NOW = new Date();

  beforeEach(async () => {
    sql = (await import('../src/db/client.js')).sql;
    runJ2 = (await import('../src/modules/memory/consolidation/j2.js')).runJ2;
    await sql`TRUNCATE TABLE topic_feedback, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${owner}, ${`u-${owner}@test.local`}, 'J2 User', 'x')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  // All three share the entity "standup" and an identical embedding (cosine 1.0),
  // so they're a theme; created days apart so J1's same-moment window never applies.
  async function seedEpisodic(text: string, daysAgo: number): Promise<string> {
    const id = randomUUID();
    const createdAt = new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1000);
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, embedding, created_at)
      VALUES (${id}, ${owner}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', 0.5, 0.8, ${JSON.stringify([{ key: 'standup', text: 'standup', role: 'thing', resolved: false }])},
        ${JSON.stringify(['work'])}, ${vec(0)}::vector, ${createdAt.toISOString()})
    `;
    return id;
  }

  it('rolls recurring episodics up into one derived object citing all sources; sources stay active; re-run is idempotent', async () => {
    const s1 = await seedEpisodic('standup slipped on infra again', 1);
    const s2 = await seedEpisodic('standup ran long, infra topic', 7);
    const s3 = await seedEpisodic('another standup delayed by infra', 14);

    const first = await runJ2({ userId: owner, now: NOW });
    expect(first.themesRolledUp).toBe(1);
    expect(first.sourcesRolledUp).toBe(3);
    const derivedId = first.derivedIds[0]!;

    // AC: one derived SEMANTIC object, source='derived', citing all three sources.
    const [derived] = await sql<
      { type: string; source: string; status: string; derived_from: string[]; has_embedding: boolean }[]
    >`
      SELECT type, source, status, derived_from, embedding IS NOT NULL AS has_embedding
      FROM memories WHERE id = ${derivedId}`;
    expect(derived!.type).toBe('semantic');
    expect(derived!.source).toBe('derived');
    expect(derived!.status).toBe('active');
    expect([...derived!.derived_from].sort()).toEqual([s1, s2, s3].sort());

    // AC: the derived object is embedded (shows up in recall).
    expect(derived!.has_embedding).toBe(true);

    // AC: the derived object is graph-linked (a memory_entities edge exists).
    const [edge] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memory_entities WHERE memory_id = ${derivedId}`;
    expect(edge!.n).toBeGreaterThan(0);

    // AC: sources remain ACTIVE and recallable (a roll-up derives, never supersedes).
    const [sources] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memories
      WHERE id IN (${s1}, ${s2}, ${s3}) AND status = 'active' AND superseded_by IS NULL`;
    expect(sources!.n).toBe(3);

    // Idempotency: a second run excludes the already-rolled-up sources → nothing new.
    const second = await runJ2({ userId: owner, now: NOW });
    expect(second.themesRolledUp).toBe(0);
    const [derivedCount] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memories WHERE user_id = ${owner} AND source = 'derived'`;
    expect(derivedCount!.n).toBe(1);
  });

  it('creates no roll-up when there is no recurring theme (a lone episodic)', async () => {
    await seedEpisodic('one-off thought', 2);
    const result = await runJ2({ userId: owner, now: NOW });
    expect(result.themesRolledUp).toBe(0);
    const [derivedCount] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memories WHERE user_id = ${owner} AND source = 'derived'`;
    expect(derivedCount!.n).toBe(0);
  });
});
