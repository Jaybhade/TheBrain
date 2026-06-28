import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Owner-scoped GET /api/memory/:id (#53 — admin memory detail slide-over).
 *
 * The detail panel renders the clicked row directly, but a linked memory may
 * not be on the loaded page, so navigating to it needs a fetch-by-id. This
 * endpoint must be owner-scoped: another user's id (or a random one) returns
 * 404 — never 403 — so existence is not leaked.
 *
 * Same DB gating + harness as memory-pagination.integration.test.ts: when
 * DATABASE_URL is unset or unreachable the suite skips so `pnpm test` stays
 * green. The Vitest globalSetup created the `*_test` DB and applied migrations.
 */

const databaseUrl = process.env.DATABASE_URL;

/** Fast connectivity probe so an unreachable DB skips rather than hangs/fails. */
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

describe.skipIf(!dbReachable)('GET /api/memory/:id — owner-scoped detail (#53)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerAndLogin() {
    const email = `user-${randomUUID()}@test.thebrain.local`;
    const password = 'super-secret-pw';
    await request(app)
      .post('/api/auth/register')
      .send({ email, password, displayName: 'Detail User' });
    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    return `Bearer ${login.body.data.tokens.accessToken as string}`;
  }

  /** Capture one memory and return its id (durable write ACKs at 202). */
  async function captureOne(auth: string, text: string): Promise<string> {
    const res = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text, source: 'text', idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    return res.body.data.memoryId as string;
  }

  it('returns the full Memory for an id the caller owns (200)', async () => {
    const auth = await registerAndLogin();
    const id = await captureOne(auth, 'a memory only I can see');

    const res = await request(app).get(`/api/memory/${id}`).set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const mem = res.body.data;
    expect(mem.id).toBe(id);
    expect(mem.rawText).toBe('a memory only I can see');
    // Full Memory shape — the fields the detail panel renders are all present.
    for (const field of [
      'type',
      'source',
      'tier',
      'heat',
      'salience',
      'confidence',
      'accessCount',
      'isPrivate',
      'createdAt',
      'encodeState',
      'tags',
      'entities',
      'links',
    ]) {
      expect(mem).toHaveProperty(field);
    }
  });

  it('returns 404 for a well-formed but unknown id (no such memory)', async () => {
    const auth = await registerAndLogin();
    const res = await request(app).get(`/api/memory/${randomUUID()}`).set('Authorization', auth);
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
  });

  it("returns 404 (not 403) for another user's memory id — no existence leak", async () => {
    const authA = await registerAndLogin();
    const id = await captureOne(authA, "user A's private thought");

    const authB = await registerAndLogin();
    const res = await request(app).get(`/api/memory/${id}`).set('Authorization', authB);
    // 404, NOT 403 — B must not learn that this memory exists.
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
  });

  it('rejects a non-uuid id with 400 (param validation)', async () => {
    const auth = await registerAndLogin();
    const res = await request(app).get('/api/memory/not-a-uuid').set('Authorization', auth);
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
  });
});
