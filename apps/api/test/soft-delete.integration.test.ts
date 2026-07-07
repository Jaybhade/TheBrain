import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Soft-delete (#111, ADR-0003): a user delete tombstones the memory (the row is
 * RETAINED), recall + list filter tombstones out, and a separate audited purge
 * job is the ONLY thing that hard-deletes — past a retention window, never from
 * the request path.
 *
 * Gated on a reachable Postgres exactly like api.integration.test.ts: when the
 * DB is unreachable the suite skips so `pnpm test` stays green. The Vitest
 * globalSetup has created the `*_test` DB, applied migrations, and started the
 * encode worker (so captures reach `encoded` and recall has a vector).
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

describe.skipIf(!dbReachable)('Soft-delete — tombstone, tombstone-aware recall, audited purge (#111)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let runPurge: typeof import('../src/modules/memory/purge-queue.js')['runPurge'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const purgeMod = await import('../src/modules/memory/purge-queue.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    memoryRepository = repoMod.memoryRepository;
    runPurge = purgeMod.runPurge;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerAndLogin(): Promise<string> {
    const email = `user-${randomUUID()}@test.thebrain.local`;
    const password = 'super-secret-pw';
    await request(app)
      .post('/api/auth/register')
      .send({ email, password, displayName: 'Test User' });
    const login = await request(app).post('/api/auth/login').send({ email, password });
    return login.body.data.tokens.accessToken as string;
  }

  /** Capture a memory (durable write only); returns its id. */
  async function capture(auth: string, text: string): Promise<string> {
    const res = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text, source: 'text', idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    return res.body.data.memoryId as string;
  }

  /**
   * Capture and DETERMINISTICALLY make the memory recallable: embed its text via
   * the (fake) embedding provider and persist the vector + `encoded` state
   * directly, exactly as the async encoder would. Used ONLY by the recall test.
   * Driving the embed inline (rather than polling the shared pg-boss encode
   * worker) keeps the tombstone-aware recall assertion hermetic — it tests #111,
   * not the unrelated encode-pipeline timing.
   */
  async function captureEncoded(auth: string, text: string): Promise<string> {
    const memoryId = await capture(auth, text);
    const { getEmbeddingProvider } = await import('../src/modules/memory/embedding/index.js');
    const [vector] = await getEmbeddingProvider().embed([text]);
    if (vector) await memoryRepository.setEmbedding(memoryId, vector);
    const { CURRENT_ENCODER_VERSION } = await import('../src/modules/memory/encoder-version.js');
    await memoryRepository.markEncoded(memoryId, CURRENT_ENCODER_VERSION);
    return memoryId;
  }

  // ── AC1: delete tombstones the row, sets deleted_at, the row is RETAINED ──
  it('AC1: DELETE tombstones the memory, stamps deleted_at, and RETAINS the row', async () => {
    const auth = `Bearer ${await registerAndLogin()}`;

    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text: 'delete me softly', source: 'text', idempotencyKey: randomUUID() });
    const memoryId: string = capture.body.data.memoryId;

    // Visible in list before delete.
    const before = await request(app).get('/api/memory').set('Authorization', auth);
    expect(before.body.data.items.map((m: { id: string }) => m.id)).toContain(memoryId);

    const del = await request(app).delete(`/api/memory/${memoryId}`).set('Authorization', auth);
    expect(del.status).toBe(204);

    // The row is RETAINED, with status flipped and deleted_at stamped.
    const [row] = await sql<{ status: string; deleted_at: Date | null }[]>`
      SELECT status, deleted_at FROM memories WHERE id = ${memoryId}`;
    expect(row).toBeDefined();
    expect(row!.status).toBe('tombstoned');
    expect(row!.deleted_at).not.toBeNull();
  });

  // ── AC2: a tombstone is hidden from list, detail, and recall (ask) ──
  it('AC2: after delete the memory is gone from list, detail (404), and recall', async () => {
    const auth = `Bearer ${await registerAndLogin()}`;
    const memoryId = await captureEncoded(auth, 'my passport number is in the blue drawer');

    // Recall finds it while active.
    const askBefore = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: 'my passport number is in the blue drawer' });
    expect(askBefore.body.data.citations.map((c: { memory: { id: string } }) => c.memory.id)).toContain(
      memoryId,
    );

    const del = await request(app).delete(`/api/memory/${memoryId}`).set('Authorization', auth);
    expect(del.status).toBe(204);

    // Hidden from list.
    const list = await request(app).get('/api/memory').set('Authorization', auth);
    expect(list.body.data.items.map((m: { id: string }) => m.id)).not.toContain(memoryId);

    // Hidden from detail (404, same as a never-existing id).
    const detail = await request(app).get(`/api/memory/${memoryId}`).set('Authorization', auth);
    expect(detail.status).toBe(404);

    // Hidden from recall — never a citation.
    const askAfter = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: 'my passport number is in the blue drawer' });
    expect(askAfter.body.data.citations.map((c: { memory: { id: string } }) => c.memory.id)).not.toContain(
      memoryId,
    );
  });

  // ── AC3: the request path never hard-deletes the source ──
  it('AC3: the request-path DELETE never hard-deletes the source row', async () => {
    const auth = `Bearer ${await registerAndLogin()}`;
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text: 'durable even when deleted', source: 'text', idempotencyKey: randomUUID() });
    const memoryId: string = capture.body.data.memoryId;

    await request(app).delete(`/api/memory/${memoryId}`).set('Authorization', auth);

    // The row must still physically exist after the request-path delete.
    const [{ count }] = await sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM memories WHERE id = ${memoryId}`;
    expect(count).toBe(1);
  });

  // ── ownership + idempotency guards ──
  it('returns 404 deleting a non-existent or another user\'s memory; repeat delete is 404', async () => {
    const authA = `Bearer ${await registerAndLogin()}`;
    const authB = `Bearer ${await registerAndLogin()}`;

    // Non-existent → 404.
    const missing = await request(app).delete(`/api/memory/${randomUUID()}`).set('Authorization', authA);
    expect(missing.status).toBe(404);

    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', authA)
      .send({ text: 'owned by A', source: 'text', idempotencyKey: randomUUID() });
    const memoryId: string = capture.body.data.memoryId;

    // B cannot delete A's memory → 404 (no existence leak), and A's row is untouched.
    const cross = await request(app).delete(`/api/memory/${memoryId}`).set('Authorization', authB);
    expect(cross.status).toBe(404);
    const stillActive = await request(app).get(`/api/memory/${memoryId}`).set('Authorization', authA);
    expect(stillActive.status).toBe(200);

    // A deletes it (204), a repeat delete is idempotent (404 — already tombstoned).
    expect((await request(app).delete(`/api/memory/${memoryId}`).set('Authorization', authA)).status).toBe(204);
    expect((await request(app).delete(`/api/memory/${memoryId}`).set('Authorization', authA)).status).toBe(404);
  });

  // ── AC4: purge selection — only past-retention tombstones are removed ──
  it('AC4: purge removes only tombstones older than retention; active + fresh tombstones survive', async () => {
    const auth = `Bearer ${await registerAndLogin()}`;

    const activeId = await capture(auth, 'still active, never deleted');
    const freshId = await capture(auth, 'deleted just now, within retention');
    const staleId = await capture(auth, 'deleted long ago, past retention');

    // Tombstone the two we intend to delete.
    expect((await request(app).delete(`/api/memory/${freshId}`).set('Authorization', auth)).status).toBe(204);
    expect((await request(app).delete(`/api/memory/${staleId}`).set('Authorization', auth)).status).toBe(204);

    const retentionDays = 30;
    const now = new Date('2026-06-30T12:00:00.000Z');

    // Backdate the STALE tombstone to 31 days ago (strictly past the cutoff) and
    // the FRESH one to 1 day ago (well within the window). A fixed `now` lets us
    // probe the boundary without waiting real time.
    const stale = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);
    const fresh = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000);
    await sql`UPDATE memories SET deleted_at = ${stale.toISOString()} WHERE id = ${staleId}`;
    await sql`UPDATE memories SET deleted_at = ${fresh.toISOString()} WHERE id = ${freshId}`;

    const summary = await runPurge({ now, retentionDays });

    // Only the stale tombstone is purged — audited count + ids.
    expect(summary.purgedCount).toBe(1);
    expect(summary.purgedIds).toEqual([staleId]);
    expect(summary.retentionDays).toBe(retentionDays);

    // Stale row is GONE; the fresh tombstone and the active row are RETAINED.
    // findById is owner-scoped (#110), so derive the owner to read the rows back.
    const [{ user_id: ownerId }] = await sql<{ user_id: string }[]>`
      SELECT user_id FROM memories WHERE id = ${activeId}`;
    expect(await memoryRepository.findById(ownerId, staleId)).toBeNull();
    const freshRow = await memoryRepository.findById(ownerId, freshId);
    expect(freshRow?.status).toBe('tombstoned');
    const activeRow = await memoryRepository.findById(ownerId, activeId);
    expect(activeRow?.status).toBe('active');
  });

  // ── purge boundary: a tombstone exactly at the cutoff is NOT removed ──
  it('AC4: purge cutoff is strict — a tombstone exactly at the boundary is retained', async () => {
    const auth = `Bearer ${await registerAndLogin()}`;
    const id = await capture(auth, 'right on the boundary');
    expect((await request(app).delete(`/api/memory/${id}`).set('Authorization', auth)).status).toBe(204);

    const retentionDays = 30;
    const now = new Date('2026-06-30T12:00:00.000Z');
    const exactlyAtCutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    await sql`UPDATE memories SET deleted_at = ${exactlyAtCutoff.toISOString()} WHERE id = ${id}`;

    const summary = await runPurge({ now, retentionDays });
    expect(summary.purgedIds).not.toContain(id);
    // findById is owner-scoped (#110), so derive the owner to read the row back.
    const [{ user_id: ownerId }] = await sql<{ user_id: string }[]>`
      SELECT user_id FROM memories WHERE id = ${id}`;
    expect((await memoryRepository.findById(ownerId, id))?.status).toBe('tombstoned');
  });
});
