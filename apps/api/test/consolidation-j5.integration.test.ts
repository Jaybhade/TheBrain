import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * J5 belief migration — DB-backed behaviour (#201, ADR-0008 §08.7). Proves the four
 * ACs against real Postgres: a confident, newer contradiction tombstones the old
 * belief (superseded_by) and recall returns the new one; a contradiction WITHOUT
 * the confidence margin keeps BOTH and tags them CHANGED_VIEW; agreement bumps
 * salience; and the supersede is reversible (clearing the tombstone restores the
 * old belief). DB-gated like the other integration suites.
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

describe.skipIf(!dbReachable)('J5 belief migration (#201)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ5: typeof import('../src/modules/memory/consolidation/j5.js')['runJ5'];
  let owner: string;
  const NOW = new Date();

  beforeEach(async () => {
    sql = (await import('../src/db/client.js')).sql;
    runJ5 = (await import('../src/modules/memory/consolidation/j5.js')).runJ5;
    await sql`TRUNCATE TABLE topic_feedback, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${owner}, ${`u-${owner}@test.local`}, 'J5 User', 'x')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Insert a semantic belief and link it to `entityKey` (shared subject for conflict detection). */
  async function seedBelief(
    text: string,
    opts: { confidence: number; salience?: number; daysAgo: number; entityKey: string },
  ): Promise<string> {
    const id = randomUUID();
    const createdAt = new Date(NOW.getTime() - opts.daysAgo * 24 * 60 * 60 * 1000);
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, created_at)
      VALUES (${id}, ${owner}, 'semantic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', ${opts.salience ?? 0.5}, ${opts.confidence},
        ${JSON.stringify([{ key: opts.entityKey, text: opts.entityKey, role: 'thing', resolved: false }])},
        ${JSON.stringify([])}, ${createdAt.toISOString()})
    `;
    // Link the belief to its subject entity (the same-entity overlap J5 keys on).
    const [entity] = await sql<{ id: string }[]>`
      INSERT INTO entities (user_id, normalized_name, display_name, role)
      VALUES (${owner}, ${opts.entityKey}, ${opts.entityKey}, 'thing')
      ON CONFLICT (user_id, normalized_name) DO UPDATE SET normalized_name = ${opts.entityKey}
      RETURNING id`;
    await sql`INSERT INTO memory_entities (memory_id, entity_id, user_id) VALUES (${id}, ${entity!.id}, ${owner})`;
    return id;
  }

  // AC1 + AC4: confident + newer contradiction supersedes; recall returns the new; reversible.
  it('a confident, newer contradiction tombstones the old belief; recall returns the new; clearing it restores', async () => {
    const oldId = await seedBelief('I love the gym', { confidence: 0.7, daysAgo: 60, entityKey: 'gym' });
    const newId = await seedBelief('I dread the gym', { confidence: 0.95, daysAgo: 0, entityKey: 'gym' });

    const result = await runJ5({ userId: owner, now: NOW });
    expect(result.superseded).toBe(1);

    // AC1: old tombstoned + superseded_by → new; new stays active (recall returns it).
    const [oldRow] = await sql<{ status: string; superseded_by: string | null }[]>`
      SELECT status, superseded_by FROM memories WHERE id = ${oldId}`;
    expect(oldRow!.status).toBe('tombstoned');
    expect(oldRow!.superseded_by).toBe(newId);
    const [newRow] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${newId}`;
    expect(newRow!.status).toBe('active');
    // Recall (active-only) returns exactly the new belief for this subject.
    const active = await sql<{ id: string }[]>`
      SELECT id FROM memories WHERE user_id = ${owner} AND type = 'semantic' AND status = 'active'`;
    expect(active.map((r) => r.id)).toEqual([newId]);

    // AC4: reversible — the tombstone is a back-pointer, not a hard delete. Clearing
    // it restores the old belief (this is the reversible primitive #203 builds on).
    await sql`UPDATE memories SET status = 'active', superseded_by = NULL, deleted_at = NULL WHERE id = ${oldId}`;
    const [restored] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${oldId}`;
    expect(restored!.status).toBe('active');
  });

  // AC2: contradiction WITHOUT the confidence margin → both kept, both CHANGED_VIEW.
  it('a contradiction without the confidence margin keeps both and tags them CHANGED_VIEW', async () => {
    const oldId = await seedBelief('I love the gym', { confidence: 0.7, daysAgo: 60, entityKey: 'gym' });
    const newId = await seedBelief('I dread the gym', { confidence: 0.75, daysAgo: 0, entityKey: 'gym' }); // only +0.05

    const result = await runJ5({ userId: owner, now: NOW });
    expect(result.changedView).toBe(1);
    expect(result.superseded).toBe(0);

    const rows = await sql<{ id: string; status: string; tags: string[] }[]>`
      SELECT id, status, tags FROM memories WHERE id IN (${oldId}, ${newId}) ORDER BY id`;
    // Neither tombstoned; both carry the CHANGED_VIEW tag.
    expect(rows.every((r) => r.status === 'active')).toBe(true);
    expect(rows.every((r) => r.tags.includes('CHANGED_VIEW'))).toBe(true);
  });

  // AC3: agreement bumps the stored belief's salience.
  it('agreement reinforces the stored belief (salience bump)', async () => {
    const oldId = await seedBelief('coffee is good', { confidence: 0.7, salience: 0.5, daysAgo: 60, entityKey: 'coffee' });
    await seedBelief('coffee is good', { confidence: 0.7, daysAgo: 0, entityKey: 'coffee' });

    const result = await runJ5({ userId: owner, now: NOW });
    expect(result.reinforced).toBe(1);

    const [oldRow] = await sql<{ salience: number }[]>`SELECT salience FROM memories WHERE id = ${oldId}`;
    expect(Number(oldRow!.salience)).toBeCloseTo(0.6, 5); // 0.5 + AGREE_SALIENCE_DELTA (0.1)
  });
});
