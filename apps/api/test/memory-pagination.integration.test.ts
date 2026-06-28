import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Pagination of GET /api/memory (#52 — admin memory browser infinite scroll).
 *
 * Offset-as-cursor contract: first page = no cursor; each page returns up to
 * `limit` items plus a `nextCursor` (stringified offset) until the end, where
 * `nextCursor` is null. Owner-scoped, hottest-first ordering is unchanged.
 *
 * Same DB gating as api.integration.test.ts: when DATABASE_URL is unset or the
 * server is unreachable the suite skips so `pnpm test` stays green. The Vitest
 * globalSetup created the `*_test` DB and applied migrations.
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

describe.skipIf(!dbReachable)('GET /api/memory — cursor pagination (#52)', () => {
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
      .send({ email, password, displayName: 'Pager User' });
    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    return `Bearer ${login.body.data.tokens.accessToken as string}`;
  }

  /** Capture `n` memories for the authed user (durable write ACKs at 202). */
  async function captureMany(auth: string, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      const res = await request(app)
        .post('/api/memory/capture')
        .set('Authorization', auth)
        .send({ text: `memory number ${i}`, source: 'text', idempotencyKey: randomUUID() });
      expect(res.status).toBe(202);
    }
  }

  it('first page (limit 20, no cursor) returns 20 items + a non-null nextCursor when more exist', async () => {
    const auth = await registerAndLogin();
    await captureMany(auth, 25);

    const res = await request(app)
      .get('/api/memory?limit=20')
      .set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.items.length).toBe(20);
    // More memories remain → cursor is the next offset.
    expect(res.body.data.nextCursor).toBe('20');
  });

  it('following the cursor walks pages with no overlap and ends with nextCursor null', async () => {
    const auth = await registerAndLogin();
    await captureMany(auth, 25);

    const page1 = await request(app).get('/api/memory?limit=20').set('Authorization', auth);
    expect(page1.status).toBe(200);
    expect(page1.body.data.items.length).toBe(20);
    const cursor = page1.body.data.nextCursor;
    expect(cursor).toBe('20');

    const page2 = await request(app)
      .get(`/api/memory?limit=20&cursor=${cursor}`)
      .set('Authorization', auth);
    expect(page2.status).toBe(200);
    // 25 total → second page has the remaining 5 and ends the list.
    expect(page2.body.data.items.length).toBe(5);
    expect(page2.body.data.nextCursor).toBeNull();

    // No id appears on both pages (offset is honoured, not re-served).
    const ids1 = new Set<string>(page1.body.data.items.map((m: { id: string }) => m.id));
    const overlap = page2.body.data.items.filter((m: { id: string }) => ids1.has(m.id));
    expect(overlap).toEqual([]);
  });

  it('exactly `limit` items in total → single page, nextCursor null (no spinner loop)', async () => {
    const auth = await registerAndLogin();
    await captureMany(auth, 20);

    const res = await request(app).get('/api/memory?limit=20').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.items.length).toBe(20);
    // No extra row beyond the limit → end of list, even though the page is full.
    expect(res.body.data.nextCursor).toBeNull();
  });

  it('rejects an out-of-range limit (validation: 1..100)', async () => {
    const auth = await registerAndLogin();
    const res = await request(app).get('/api/memory?limit=999').set('Authorization', auth);
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
  });
});
