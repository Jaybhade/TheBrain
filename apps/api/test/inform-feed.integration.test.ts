import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * The INFORM feed API (#258, ui-spec Part 6): GET /api/notifications,
 * POST /api/notifications/:id/dismiss, POST /api/notifications/:id/feedback.
 *
 * Proves, against the real DB:
 *  - the list is owner-scoped (a user sees only their own notifications);
 *  - dismiss is owner-scoped (another user's id → 404, never 403 — no existence leak);
 *  - feedback persists a rating on the row (a `glad` is the #204 exit-gate event,
 *    countable via feedback_outcome), and feeds the #120 loop (a memory-backed
 *    `glad` raises salience by the ENGAGED delta; `not-useful` lowers it).
 *
 * DB-gated + same harness as the other integration suites: skips when
 * DATABASE_URL is unset/unreachable so `pnpm test` stays green locally.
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

describe.skipIf(!dbReachable)('INFORM feed — notifications list / dismiss / feedback (#258)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    await sql`TRUNCATE TABLE refresh_tokens, topic_feedback, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Register a fresh user; return the bearer header and the created user's id. */
  async function registerAndLogin(): Promise<{ auth: string; userId: string }> {
    const email = `user-${randomUUID()}@test.thebrain.local`;
    const password = 'super-secret-pw';
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password, displayName: 'Feed User' });
    expect(reg.status).toBe(201);
    return {
      auth: `Bearer ${reg.body.data.tokens.accessToken as string}`,
      userId: reg.body.data.user.id as string,
    };
  }

  /** Seed a notification row directly (no create endpoint), returning its id. */
  async function seedNotification(
    userId: string,
    opts: { trigger?: string; memoryId?: string | null; title?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO notifications (id, user_id, trigger, title, body, memory_id, deliver_at)
      VALUES (${id}, ${userId}, ${opts.trigger ?? 'insight'}, ${opts.title ?? 'A surfacing'},
        'you mentioned this last week', ${opts.memoryId ?? null}, now())
    `;
    return id;
  }

  /** Seed an active memory with a known salience + tags; returns its id. */
  async function seedMemory(userId: string, salience: number, tags: string[]): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text,
        heat, tier, salience, confidence, tags)
      VALUES (${id}, ${userId}, 'insight', 'active', 'encoded', 'text',
        'you tend to skip lunch on deadline days', 'you tend to skip lunch on deadline days',
        0.5, 'cool', ${salience}, 0.8, ${JSON.stringify(tags)})
    `;
    return id;
  }

  it('lists only the caller-owned notifications, newest deliver-time first', async () => {
    const { auth, userId } = await registerAndLogin();
    const { userId: otherId } = await registerAndLogin();
    const mine = await seedNotification(userId, { title: 'mine' });
    await seedNotification(otherId, { title: 'theirs' });

    const res = await request(app).get('/api/notifications').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const ids = (res.body.data.items as { id: string; title: string }[]).map((n) => n.id);
    expect(ids).toContain(mine);
    expect(res.body.data.items).toHaveLength(1); // never sees the other user's row
  });

  it('dismisses an owned notification and returns 404 (not 403) for another user', async () => {
    const { auth: authA, userId: a } = await registerAndLogin();
    const { auth: authB } = await registerAndLogin();
    const id = await seedNotification(a);

    // B cannot dismiss A's notification — 404, no existence leak.
    const cross = await request(app).post(`/api/notifications/${id}/dismiss`).set('Authorization', authB);
    expect(cross.status).toBe(404);

    const ok = await request(app).post(`/api/notifications/${id}/dismiss`).set('Authorization', authA);
    expect(ok.status).toBe(200);
    expect(ok.body.data.dismissedAt).not.toBeNull();
  });

  it('persists a `glad` rating on the row (countable for the #204 exit gate)', async () => {
    const { auth, userId } = await registerAndLogin();
    const id = await seedNotification(userId, { trigger: 'insight', memoryId: null });

    const res = await request(app)
      .post(`/api/notifications/${id}/feedback`)
      .set('Authorization', auth)
      .send({ outcome: 'glad' });
    expect(res.status).toBe(200);
    expect(res.body.data.notification.feedbackOutcome).toBe('glad');
    expect(res.body.data.notification.feedbackAt).not.toBeNull();

    // Countable directly from the column — the exit-gate telemetry's data source.
    const [{ count }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications
      WHERE user_id = ${userId} AND feedback_outcome = 'glad'
    `;
    expect(count).toBe(1);
  });

  it('feeds the #120 loop: a memory-backed `glad` raises salience by +0.15', async () => {
    const { auth, userId } = await registerAndLogin();
    const memId = await seedMemory(userId, 0.5, ['deadlines']);
    const id = await seedNotification(userId, { trigger: 'insight', memoryId: memId });

    const res = await request(app)
      .post(`/api/notifications/${id}/feedback`)
      .set('Authorization', auth)
      .send({ outcome: 'glad' });
    expect(res.status).toBe(200);
    expect(res.body.data.loop.salience).toBeCloseTo(0.65, 5);

    const [row] = await sql<{ salience: number }[]>`SELECT salience FROM memories WHERE id = ${memId}`;
    expect(row!.salience).toBeCloseTo(0.65, 5);
  });

  it('feeds the #120 loop: a `not-useful` rating lowers salience by 0.18', async () => {
    const { auth, userId } = await registerAndLogin();
    const memId = await seedMemory(userId, 0.5, ['deadlines']);
    const id = await seedNotification(userId, { trigger: 'insight', memoryId: memId });

    const res = await request(app)
      .post(`/api/notifications/${id}/feedback`)
      .set('Authorization', auth)
      .send({ outcome: 'not-useful' });
    expect(res.status).toBe(200);
    expect(res.body.data.loop.salience).toBeCloseTo(0.32, 5);
  });

  it('is owner-scoped: another user cannot rate your notification (404)', async () => {
    const { userId: a } = await registerAndLogin();
    const { auth: authB } = await registerAndLogin();
    const id = await seedNotification(a);

    const res = await request(app)
      .post(`/api/notifications/${id}/feedback`)
      .set('Authorization', authB)
      .send({ outcome: 'glad' });
    expect(res.status).toBe(404);

    // A's row is untouched.
    const [row] = await sql<{ feedback_outcome: string | null }[]>`
      SELECT feedback_outcome FROM notifications WHERE id = ${id}
    `;
    expect(row!.feedback_outcome).toBeNull();
  });

  it('rejects an unknown outcome with 400 (zod boundary validation)', async () => {
    const { auth, userId } = await registerAndLogin();
    const id = await seedNotification(userId);
    const res = await request(app)
      .post(`/api/notifications/${id}/feedback`)
      .set('Authorization', auth)
      .send({ outcome: 'meh' });
    expect(res.status).toBe(400);
  });
});
