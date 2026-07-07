import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * User lifecycle controls — suspend / reactivate (#267, epic #90). Proves the
 * operator surface + enforcement against real Postgres:
 *   - a suspended user is locked out at BOTH auth gates (login, refresh) AND has
 *     in-flight access tokens rejected by `requireAuth` on the next request;
 *   - suspension revokes every session/refresh token atomically;
 *   - no notification delivery and no consolidation night while suspended, both
 *     resuming after reactivation (frozen `now`);
 *   - self-suspension is rejected, plain admin 403s, both actions are audited;
 *   - suspend/reactivate mutate ONLY status/session rows — memory counts unchanged
 *     (invariant §2.3).
 *
 * DB-gated like the other integration suites: skips when Postgres is unreachable.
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

describe.skipIf(!dbReachable)('user lifecycle — suspend / reactivate (#267)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    await sql`TRUNCATE TABLE admin_audit_log, refresh_tokens, notifications, device_tokens, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{
    id: string;
    email: string;
    token: string;
    refreshToken: string;
  }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return {
      id: reg.body.data.user.id,
      email,
      token: reg.body.data.tokens.accessToken,
      refreshToken: reg.body.data.tokens.refreshToken,
    };
  }

  /** Register, set `role` in the DB, then re-login so the JWT carries the role. */
  async function registerWithRole(
    role: 'admin' | 'superadmin',
  ): Promise<{ id: string; email: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: role[0]!.toUpperCase() });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, email, token: login.body.data.tokens.accessToken };
  }

  async function insertMemory(userId: string): Promise<void> {
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, heat, tier)
      VALUES (${randomUUID()}, ${userId}, 'episodic', 'active', 'encoded', 'text', 'x', 'x', 0.5, 'cool')`;
  }

  it('AC1/AC2: suspend revokes all sessions and locks login, refresh, and in-flight tokens', async () => {
    const superadmin = await registerWithRole('superadmin');
    // Two live sessions: register issued one, log in a second time for the other.
    const target = await registerUser();
    const login2 = await request(app)
      .post('/api/auth/login')
      .send({ email: target.email, password: 'super-secret-pw' });
    expect(login2.status).toBe(200);
    const secondRefresh = login2.body.data.tokens.refreshToken as string;

    // Sanity: the in-flight access token works before suspension.
    const before = await request(app)
      .get('/api/auth/me')
      .set({ Authorization: `Bearer ${target.token}` });
    expect(before.status).toBe(200);

    // Suspend.
    const suspend = await request(app)
      .post(`/api/admin/users/${target.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    expect(suspend.status).toBe(200);
    expect(suspend.body.data.status).toBe('suspended');
    // Both live refresh tokens killed atomically (register + login2).
    expect(suspend.body.data.revokedCount).toBe(2);

    // AC2: every refresh token is revoked.
    const [{ active }] = await sql<{ active: number }[]>`
      SELECT count(*)::int AS active FROM refresh_tokens WHERE user_id = ${target.id} AND revoked_at IS NULL`;
    expect(active).toBe(0);

    // AC1: login rejected with the distinct machine-readable code.
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: target.email, password: 'super-secret-pw' });
    expect(login.status).toBe(401);
    expect(login.body.error.code).toBe('ACCOUNT_SUSPENDED');

    // AC1: refresh rejected (both the revoked token AND, defensively, the status gate).
    const refresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: secondRefresh });
    expect(refresh.status).toBe(401);

    // AC1: the in-flight access token is rejected on its NEXT request.
    const after = await request(app)
      .get('/api/auth/me')
      .set({ Authorization: `Bearer ${target.token}` });
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('reactivate lets the user log in fresh again', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();

    await request(app)
      .post(`/api/admin/users/${target.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    // Locked out.
    expect(
      (await request(app).post('/api/auth/login').send({ email: target.email, password: 'super-secret-pw' }))
        .status,
    ).toBe(401);

    const react = await request(app)
      .post(`/api/admin/users/${target.id}/reactivate`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    expect(react.status).toBe(200);
    expect(react.body.data.status).toBe('active');

    // Fresh login works again.
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: target.email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
  });

  it('AC4: self-suspension rejected (400); plain admin 403; both actions audited', async () => {
    const superadmin = await registerWithRole('superadmin');
    const admin = await registerWithRole('admin');
    const target = await registerUser();

    // Self-suspension rejected.
    const self = await request(app)
      .post(`/api/admin/users/${superadmin.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    expect(self.status).toBe(400);

    // Plain admin (not superadmin) is forbidden on both routes.
    expect(
      (await request(app)
        .post(`/api/admin/users/${target.id}/suspend`)
        .set({ Authorization: `Bearer ${admin.token}` })).status,
    ).toBe(403);
    expect(
      (await request(app)
        .post(`/api/admin/users/${target.id}/reactivate`)
        .set({ Authorization: `Bearer ${admin.token}` })).status,
    ).toBe(403);

    // Suspend then reactivate → both audited.
    await request(app)
      .post(`/api/admin/users/${target.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    await request(app)
      .post(`/api/admin/users/${target.id}/reactivate`)
      .set({ Authorization: `Bearer ${superadmin.token}` });

    const suspendAudit = await sql<{ actor_user_id: string; target_user_id: string }[]>`
      SELECT actor_user_id, target_user_id FROM admin_audit_log WHERE action = 'user_suspend'`;
    expect(suspendAudit).toHaveLength(1);
    expect(suspendAudit[0]!.actor_user_id).toBe(superadmin.id);
    expect(suspendAudit[0]!.target_user_id).toBe(target.id);

    const reactivateAudit = await sql<{ action: string }[]>`
      SELECT action FROM admin_audit_log WHERE action = 'user_reactivate'`;
    expect(reactivateAudit).toHaveLength(1);

    // The rejected self-suspend wrote NO audit row.
    const superadminSuspend = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'user_suspend' AND target_user_id = ${superadmin.id}`;
    expect(superadminSuspend[0]!.n).toBe(0);
  });

  it('AC5: suspend/reactivate do not mutate user data (memory count unchanged)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    await insertMemory(target.id);
    await insertMemory(target.id);
    await insertMemory(target.id);

    const countMemories = async () => {
      const [{ n }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM memories WHERE user_id = ${target.id}`;
      return n;
    };
    expect(await countMemories()).toBe(3);

    await request(app)
      .post(`/api/admin/users/${target.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    expect(await countMemories()).toBe(3);

    await request(app)
      .post(`/api/admin/users/${target.id}/reactivate`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    expect(await countMemories()).toBe(3);
  });

  it('404s a suspend/reactivate for a non-existent user (no audit row)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const ghost = randomUUID();
    expect(
      (await request(app)
        .post(`/api/admin/users/${ghost}/suspend`)
        .set({ Authorization: `Bearer ${superadmin.token}` })).status,
    ).toBe(404);
    expect(
      (await request(app)
        .post(`/api/admin/users/${ghost}/reactivate`)
        .set({ Authorization: `Bearer ${superadmin.token}` })).status,
    ).toBe(404);
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM admin_audit_log`;
    expect(n).toBe(0);
  });

  it('AC3: no notification delivery while suspended, resumes after reactivation', async () => {
    const deliveryMod = await import('../src/modules/notifications/delivery.js');
    const repoMod = await import('../src/modules/notifications/notifications.repository.js');
    const { deliverNotification } = deliveryMod;
    const repo = repoMod.notificationsRepository;

    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    await repo.registerToken(target.id, `ExponentPushToken[${randomUUID()}]`);

    // Frozen clock, well outside quiet hours (12:00 UTC) so quiet-hours never
    // interferes with the assertion.
    const now = new Date('2026-07-08T12:00:00.000Z');
    const baseInput = {
      userId: target.id,
      trigger: 'time' as const,
      notificationClass: 'INTERRUPT' as const,
      title: 'ping',
      body: 'body',
      memoryId: null,
      deliverAt: now,
    };

    // Suspend, then attempt delivery → suppressed, nothing recorded/sent.
    await request(app)
      .post(`/api/admin/users/${target.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });

    const suppressed = await deliverNotification(
      { ...baseInput, deliveryKey: `k:${randomUUID()}` },
      { now },
    );
    expect(suppressed.suppressed).toBe(true);
    expect(suppressed.delivered).toBe(false);
    const [{ n: rowsWhileSuspended }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications WHERE user_id = ${target.id}`;
    expect(rowsWhileSuspended).toBe(0);

    // Reactivate, then delivery resumes.
    await request(app)
      .post(`/api/admin/users/${target.id}/reactivate`)
      .set({ Authorization: `Bearer ${superadmin.token}` });

    const delivered = await deliverNotification(
      { ...baseInput, deliveryKey: `k:${randomUUID()}` },
      { now },
    );
    expect(delivered.suppressed).toBe(false);
    expect(delivered.delivered).toBe(true);
    expect(delivered.devices).toBe(1);
  });

  it('AC3: no consolidation night is enqueued for a suspended user, resumes after reactivation', async () => {
    const consolidationMod = await import('../src/modules/memory/consolidation-queue.js');
    const { runConsolidationTick } = consolidationMod;

    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    // Force the user's local time to the consolidation hour so they are "due".
    // CONSOLIDATION_LOCAL_HOUR defaults to 3; pin tz to UTC and now to 03:00 UTC.
    await sql`UPDATE users SET tz = 'UTC' WHERE id = ${target.id}`;
    await sql`UPDATE users SET tz = 'UTC' WHERE id = ${superadmin.id}`;
    const now = new Date('2026-07-08T03:00:00.000Z');

    // Collect the userIds each tick enqueues via a fake pg-boss `send`.
    const enqueue = () => {
      const enqueued: string[] = [];
      const boss = {
        send: async (_queue: string, data: { userId: string }) => {
          enqueued.push(data.userId);
          return null;
        },
      };
      return { boss, enqueued };
    };

    // Active → both users are due and enqueued.
    const active = enqueue();
    await runConsolidationTick(active.boss, { now });
    expect(active.enqueued).toContain(target.id);

    // Suspend the target → the tick skips them (superadmin still due).
    await request(app)
      .post(`/api/admin/users/${target.id}/suspend`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    const suspended = enqueue();
    await runConsolidationTick(suspended.boss, { now });
    expect(suspended.enqueued).not.toContain(target.id);
    expect(suspended.enqueued).toContain(superadmin.id);

    // Reactivate → the target is due again.
    await request(app)
      .post(`/api/admin/users/${target.id}/reactivate`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    const reactivated = enqueue();
    await runConsolidationTick(reactivated.boss, { now });
    expect(reactivated.enqueued).toContain(target.id);
  });
});
