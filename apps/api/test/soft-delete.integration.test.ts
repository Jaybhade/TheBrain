import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';

/**
 * Soft-delete: tombstone + tombstone-aware recall/list + audited purge (#111,
 * §11/§12 "never hard-delete", per ADR-0003).
 *
 * Two layers, both hermetic against the `*_test` DB the Vitest globalSetup
 * created + migrated (no network; AI providers pinned to fakes):
 *  - HTTP DELETE /api/memory/:id — proves a delete hides the memory from
 *    recall/list while the source row is retained, is owner-scoped (404, never
 *    a hard error, for another user), and never issues a hard DELETE on the
 *    request path.
 *  - The purge job (`runPurge`) — proves it removes ONLY tombstones older than
 *    the retention window, leaving active rows and fresh tombstones untouched.
 *    `now` is injected so the retention boundary is deterministic (no sleeping).
 *
 * Same DB gate as the other integration suites: when DATABASE_URL is unset or
 * unreachable the suite skips so `pnpm test` stays green where no DB is present.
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

describe.skipIf(!dbReachable)('soft-delete — tombstone, recall filtering, audited purge (#111)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let db: typeof import('../src/db/client.js')['db'];
  let memories: typeof import('../src/db/schema.js')['memories'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let runPurge: typeof import('../src/modules/memory/purge-queue.js')['runPurge'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    const schemaMod = await import('../src/db/schema.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const purgeMod = await import('../src/modules/memory/purge-queue.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    db = clientMod.db;
    memories = schemaMod.memories;
    memoryRepository = repoMod.memoryRepository;
    runPurge = purgeMod.runPurge;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerAndLogin() {
    const email = `del-${randomUUID()}@test.thebrain.local`;
    const password = 'super-secret-pw';
    await request(app).post('/api/auth/register').send({ email, password, displayName: 'Del User' });
    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    return `Bearer ${login.body.data.tokens.accessToken as string}`;
  }

  async function captureOne(auth: string, text: string): Promise<string> {
    const res = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text, source: 'text', idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    return res.body.data.memoryId as string;
  }

  /** The raw DB row (bypasses the tombstone-aware repository reads). */
  async function rawRow(id: string) {
    const [row] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
    return row;
  }

  it('DELETE hides the memory from list + detail but retains the source row', async () => {
    const auth = await registerAndLogin();
    const id = await captureOne(auth, 'a thought I will delete');

    const del = await request(app).delete(`/api/memory/${id}`).set('Authorization', auth);
    expect(del.status).toBe(204);

    // Hidden from detail (404, not 403/500) and from the list working set.
    const detail = await request(app).get(`/api/memory/${id}`).set('Authorization', auth);
    expect(detail.status).toBe(404);
    const list = await request(app).get('/api/memory').set('Authorization', auth);
    expect(list.status).toBe(200);
    expect((list.body.data.items as Array<{ id: string }>).some((m) => m.id === id)).toBe(false);

    // ...but the source row is RETAINED — tombstoned, deletedAt stamped, no hard
    // delete on the request path.
    const row = await rawRow(id);
    expect(row).toBeDefined();
    expect(row!.status).toBe('tombstoned');
    expect(row!.deletedAt).not.toBeNull();
  });

  it('DELETE is owner-scoped and idempotent — 404 for another user / a re-delete', async () => {
    const authA = await registerAndLogin();
    const id = await captureOne(authA, "user A's deletable memory");

    // Another user cannot delete it — 404 (existence not leaked), row untouched.
    const authB = await registerAndLogin();
    const cross = await request(app).delete(`/api/memory/${id}`).set('Authorization', authB);
    expect(cross.status).toBe(404);
    expect((await rawRow(id))!.status).toBe('active');

    // Owner deletes once (204), a second delete is a 404 miss (already tombstoned).
    expect((await request(app).delete(`/api/memory/${id}`).set('Authorization', authA)).status).toBe(204);
    expect((await request(app).delete(`/api/memory/${id}`).set('Authorization', authA)).status).toBe(404);
  });

  it('the purge job removes only past-retention tombstones (active + fresh untouched)', async () => {
    const auth = await registerAndLogin();
    const activeId = await captureOne(auth, 'still active');
    const freshDelId = await captureOne(auth, 'recently deleted');
    const oldDelId = await captureOne(auth, 'deleted long ago');

    const userId = (await rawRow(activeId))!.userId;
    const now = new Date('2026-06-01T00:00:00Z');
    const fresh = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000); // 1 day ago
    const old = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000); // 40 days ago (> 30d retention)

    // Tombstone two of them with controlled deletion timestamps.
    expect(await memoryRepository.softDelete(userId, freshDelId, fresh)).toBe(true);
    expect(await memoryRepository.softDelete(userId, oldDelId, old)).toBe(true);

    // Run the audited sweep as of `now` (default 30-day retention).
    const purged = await runPurge(now);

    // Only the 40-day-old tombstone is hard-deleted.
    expect(purged).toEqual([oldDelId]);
    expect(await rawRow(oldDelId)).toBeUndefined(); // physically gone
    expect((await rawRow(freshDelId))!.status).toBe('tombstoned'); // within retention — kept
    expect((await rawRow(activeId))!.status).toBe('active'); // never a purge target
  });

  it('purgeTombstonedBefore never targets active rows directly', async () => {
    const auth = await registerAndLogin();
    const activeId = await captureOne(auth, 'active row');
    // A cutoff far in the future would purge any eligible tombstone — but an
    // active row has no deletedAt and must be excluded regardless.
    const purged = await memoryRepository.purgeTombstonedBefore(new Date('2099-01-01T00:00:00Z'));
    expect(purged).not.toContain(activeId);
    expect((await rawRow(activeId))!.status).toBe('active');
  });
});
