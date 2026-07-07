import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Consolidation reversal — DB-backed round trips (#203, ADR-0008 §08.5/§08.7).
 * Proves the inverse of consolidation against real Postgres: a J1 merge and a J5
 * supersession can each be undone (fragments/beliefs restored to active), the
 * reversal is owner-scoped (cross-user is impossible), and a reversed row is no
 * longer a purge candidate. DB-gated like the other integration suites.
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

describe.skipIf(!dbReachable)('consolidation reversal (#203)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ1: typeof import('../src/modules/memory/consolidation/j1.js')['runJ1'];
  let runJ5: typeof import('../src/modules/memory/consolidation/j5.js')['runJ5'];
  let runPurge: typeof import('../src/modules/memory/purge-queue.js')['runPurge'];
  const NOW = new Date();

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    runJ1 = (await import('../src/modules/memory/consolidation/j1.js')).runJ1;
    runJ5 = (await import('../src/modules/memory/consolidation/j5.js')).runJ5;
    runPurge = (await import('../src/modules/memory/purge-queue.js')).runPurge;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{ userId: string; auth: string }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return { userId: reg.body.data.user.id as string, auth: `Bearer ${reg.body.data.tokens.accessToken}` };
  }

  /** Seed a same-moment fragment (with a graph edge) so J1 will merge a cluster. */
  async function seedFragment(userId: string, text: string, minsAgo: number): Promise<string> {
    const id = randomUUID();
    const createdAt = new Date(NOW.getTime() - minsAgo * 60_000);
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, embedding, created_at)
      VALUES (${id}, ${userId}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', 0.5, 0.8, ${JSON.stringify([{ key: 'mom', text: 'mom', role: 'thing', resolved: false }])},
        ${JSON.stringify(['t'])}, ${vec(0)}::vector, ${createdAt.toISOString()})`;
    const [entity] = await sql<{ id: string }[]>`
      INSERT INTO entities (user_id, normalized_name, display_name, role) VALUES (${userId}, 'mom', 'mom', 'thing')
      ON CONFLICT (user_id, normalized_name) DO UPDATE SET normalized_name = 'mom' RETURNING id`;
    await sql`INSERT INTO memory_entities (memory_id, entity_id, user_id) VALUES (${id}, ${entity!.id}, ${userId})`;
    return id;
  }

  async function seedBelief(userId: string, text: string, confidence: number, daysAgo: number): Promise<string> {
    const id = randomUUID();
    const createdAt = new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1000);
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, created_at)
      VALUES (${id}, ${userId}, 'semantic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', 0.5, ${confidence},
        ${JSON.stringify([{ key: 'gym', text: 'gym', role: 'thing', resolved: false }])}, '[]'::jsonb, ${createdAt.toISOString()})`;
    const [entity] = await sql<{ id: string }[]>`
      INSERT INTO entities (user_id, normalized_name, display_name, role) VALUES (${userId}, 'gym', 'gym', 'thing')
      ON CONFLICT (user_id, normalized_name) DO UPDATE SET normalized_name = 'gym' RETURNING id`;
    await sql`INSERT INTO memory_entities (memory_id, entity_id, user_id) VALUES (${id}, ${entity!.id}, ${userId})`;
    return id;
  }

  // AC1: merge → reverse → fragments active + graph-linked again, merged tombstoned.
  it('un-merges a J1 compaction: fragments restored + recallable, merged object tombstoned', async () => {
    const { userId, auth } = await registerUser();
    const f1 = await seedFragment(userId, 'call mom', 5);
    const f2 = await seedFragment(userId, 'mom birthday friday', 15);
    const j1 = await runJ1({ userId, now: NOW });
    expect(j1.clustersMerged).toBe(1);
    const mergedId = j1.mergedIds[0]!;

    // Precondition: fragments tombstoned + superseded_by the merged object.
    const [pre] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memories WHERE id IN (${f1}, ${f2}) AND status = 'tombstoned' AND superseded_by = ${mergedId}`;
    expect(pre!.n).toBe(2);

    // Reverse via the authed API route.
    const res = await request(app).post(`/api/memory/${mergedId}/reverse-merge`).set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.restoredIds.sort()).toEqual([f1, f2].sort());

    // Fragments active again, deleted_at cleared, superseded_by cleared.
    const restored = await sql<{ status: string; superseded_by: string | null; deleted_at: Date | null }[]>`
      SELECT status, superseded_by, deleted_at FROM memories WHERE id IN (${f1}, ${f2})`;
    expect(restored.every((r) => r.status === 'active' && r.superseded_by === null && r.deleted_at === null)).toBe(true);
    // Graph edges intact → fragments participate in the active-only graph again.
    const [{ edges }] = await sql<{ edges: number }[]>`
      SELECT count(*)::int AS edges FROM memory_entities WHERE memory_id IN (${f1}, ${f2})`;
    expect(edges).toBe(2);
    // The merged object is now tombstoned.
    const [merged] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${mergedId}`;
    expect(merged!.status).toBe('tombstoned');
  });

  // AC2: supersede → reverse → old belief active again.
  it('un-supersedes a J5 belief: the old belief is active again', async () => {
    const { userId, auth } = await registerUser();
    const oldId = await seedBelief(userId, 'I love the gym', 0.7, 60);
    await seedBelief(userId, 'I dread the gym', 0.95, 0);
    const j5 = await runJ5({ userId, now: NOW });
    expect(j5.superseded).toBe(1);
    const [tomb] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${oldId}`;
    expect(tomb!.status).toBe('tombstoned');

    const res = await request(app).post(`/api/memory/${oldId}/reverse-supersession`).set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.restoredId).toBe(oldId);

    const [restored] = await sql<{ status: string; superseded_by: string | null; deleted_at: Date | null }[]>`
      SELECT status, superseded_by, deleted_at FROM memories WHERE id = ${oldId}`;
    expect(restored!.status).toBe('active');
    expect(restored!.superseded_by).toBeNull();
    expect(restored!.deleted_at).toBeNull();
  });

  // AC3: reversed rows are no longer purge candidates (deleted_at cleared).
  it('a reversed fragment is no longer a purge candidate even at zero retention', async () => {
    const { userId, auth } = await registerUser();
    const f1 = await seedFragment(userId, 'call mom', 5);
    const f2 = await seedFragment(userId, 'mom birthday friday', 15);
    const mergedId = (await runJ1({ userId, now: NOW })).mergedIds[0]!;
    await request(app).post(`/api/memory/${mergedId}/reverse-merge`).set('Authorization', auth).expect(200);

    // Purge with zero retention: everything tombstoned-past-cutoff is eligible.
    const summary = await runPurge({ now: new Date(NOW.getTime() + 1000), retentionDays: 0 });
    // The restored fragments are active → never purged; they survive.
    expect(summary.purgedIds).not.toContain(f1);
    expect(summary.purgedIds).not.toContain(f2);
    const [{ live }] = await sql<{ live: number }[]>`
      SELECT count(*)::int AS live FROM memories WHERE id IN (${f1}, ${f2}) AND status = 'active'`;
    expect(live).toBe(2);
  });

  // AC4: cross-user reversal is impossible (isolation invariant #110).
  it('cannot reverse another user’s merge (owner-scoped → 404, merge left intact)', async () => {
    const alice = await registerUser();
    const bob = await registerUser();
    const f1 = await seedFragment(alice.userId, 'call mom', 5);
    const f2 = await seedFragment(alice.userId, 'mom birthday friday', 15);
    const mergedId = (await runJ1({ userId: alice.userId, now: NOW })).mergedIds[0]!;

    // Bob tries to reverse Alice's merge → 404 (indistinguishable from missing).
    const res = await request(app).post(`/api/memory/${mergedId}/reverse-merge`).set('Authorization', bob.auth);
    expect(res.status).toBe(404);

    // Alice's merge is untouched: fragments still tombstoned, merged still active.
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memories WHERE id IN (${f1}, ${f2}) AND status = 'tombstoned'`;
    expect(n).toBe(2);
    const [merged] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${mergedId}`;
    expect(merged!.status).toBe('active');
  });
});
