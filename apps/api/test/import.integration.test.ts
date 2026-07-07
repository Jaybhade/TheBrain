import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Bulk import — DB-backed API tests (#63). Proves the import verb against real
 * Postgres: partial success (empty items rejected, valid ones imported), memories
 * persisted as source='import', content-hash idempotency (no duplicates on
 * re-import), batch status, and the 3/min rate limit. DB-gated like the others.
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

describe.skipIf(!dbReachable)('bulk import (#63)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    await sql`TRUNCATE TABLE import_batches, refresh_tokens, notifications, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{ id: string; auth: string }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return { id: reg.body.data.user.id, auth: `Bearer ${reg.body.data.tokens.accessToken}` };
  }

  it('imports valid items, rejects empty ones per-item, persists source=import', async () => {
    const { id: userId, auth } = await registerUser();
    const res = await request(app)
      .post('/api/memory/import')
      .set({ Authorization: auth })
      .send([{ text: 'first note' }, { text: '   ' }, { text: 'third note', tags: ['x'], type: 'semantic' }]);

    expect(res.status).toBe(200);
    expect(res.body.data.accepted).toBe(2);
    expect(res.body.data.rejected).toBe(1);
    expect(res.body.data.ids).toHaveLength(2);
    expect(res.body.data.errors).toEqual([{ index: 1, error: 'text is empty' }]);
    expect(res.body.data.batchId).toBeTypeOf('string');

    const rows = await sql<{ source: string; type: string }[]>`
      SELECT source, type FROM memories WHERE user_id = ${userId} ORDER BY text`;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.source === 'import')).toBe(true);
    expect(rows.some((r) => r.type === 'semantic')).toBe(true);
  });

  it('is idempotent: re-importing the same text+createdAt creates no duplicate', async () => {
    const { id: userId, auth } = await registerUser();
    const items = [{ text: 'dup note', createdAt: '2026-01-01T00:00:00.000Z' }];

    const first = await request(app).post('/api/memory/import').set({ Authorization: auth }).send(items);
    const second = await request(app).post('/api/memory/import').set({ Authorization: auth }).send(items);
    expect(first.body.data.ids[0]).toBe(second.body.data.ids[0]); // same memory resolved
    expect(second.body.data.accepted).toBe(1); // still "accepted" (idempotent), not a new row

    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memories WHERE user_id = ${userId} AND source = 'import'`;
    expect(n).toBe(1); // exactly one row despite two imports
  });

  it('exposes batch status (owner-scoped; 404 for a foreign/unknown batch)', async () => {
    const alice = await registerUser();
    const bob = await registerUser();
    const imp = await request(app)
      .post('/api/memory/import')
      .set({ Authorization: alice.auth })
      .send([{ text: 'a' }, { text: 'b' }, { text: '' }]);
    const batchId = imp.body.data.batchId as string;

    const status = await request(app).get(`/api/memory/import/status/${batchId}`).set({ Authorization: alice.auth });
    expect(status.status).toBe(200);
    expect(status.body.data.accepted).toBe(2);
    expect(status.body.data.rejected).toBe(1);
    // Every persisted batch memory is in exactly one encode state; the sum is stable
    // even though the real encode worker may advance pending → encoded meanwhile.
    const { pending, encoding, encoded } = status.body.data;
    expect(pending + encoding + encoded).toBe(2);

    // Bob cannot see Alice's batch; an unknown id 404s too.
    expect((await request(app).get(`/api/memory/import/status/${batchId}`).set({ Authorization: bob.auth })).status).toBe(404);
    expect((await request(app).get(`/api/memory/import/status/${randomUUID()}`).set({ Authorization: alice.auth })).status).toBe(404);
  });

  it('rate-limits to 3 requests/minute per user (4th → 429)', async () => {
    const { auth } = await registerUser();
    const body = [{ text: 'rate note' }];
    for (let i = 0; i < 3; i++) {
      expect((await request(app).post('/api/memory/import').set({ Authorization: auth }).send(body)).status).toBe(200);
    }
    const fourth = await request(app).post('/api/memory/import').set({ Authorization: auth }).send(body);
    expect(fourth.status).toBe(429);
  });

  it('rejects an over-limit batch (> 500 items) with a 400', async () => {
    const { auth } = await registerUser();
    const tooMany = Array.from({ length: 501 }, (_, i) => ({ text: `n${i}` }));
    const res = await request(app).post('/api/memory/import').set({ Authorization: auth }).send(tooMany);
    expect(res.status).toBe(400);
  });
});
