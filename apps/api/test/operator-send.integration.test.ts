import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Operator-composed notifications (#262, epic #90, ADR-0004 §07). A superadmin
 * composes a notification and sends it to ONE user or BROADCASTS it to all,
 * through the SAME policy-governed delivery pipeline as any other push.
 *
 * Acceptance criteria proven here:
 *  - Superadmin send to a user lands via the delivery pipeline (row created) and
 *    is audit-logged (`operator_notify` row with actor + target).
 *  - A plain user AND a plain admin both get 403 (superadmin-only); superadmin
 *    succeeds (202).
 *  - Broadcast to N seeded users creates one notification row per user, and
 *    re-running the SAME batch id delivers zero duplicates (idempotent, #114).
 *
 * Hermetic: the delivery clock is INJECTED (`now` = local noon) with the default
 * UTC tz so the send is NEVER quiet-hours-held (M10) — the row-creation
 * assertions are deterministic. The fake push sender records sends without a
 * device/network. DB-gated like the other integration suites.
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

// Local noon UTC — outside the 22:00–08:00 quiet window, so a TIMELY operator
// send delivers instead of being held.
const NOON = new Date('2026-07-07T12:00:00.000Z');

describe.skipIf(!dbReachable)('Operator-composed notifications (#262)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let sendOperatorNotification: typeof import('../src/modules/notifications/operator-send.js')['sendOperatorNotification'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    sendOperatorNotification = (await import('../src/modules/notifications/operator-send.js'))
      .sendOperatorNotification;
    await sql`TRUNCATE TABLE admin_audit_log, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{ id: string; email: string; token: string }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return { id: reg.body.data.user.id, email, token: reg.body.data.tokens.accessToken };
  }

  /** Register, set the role in the DB, then re-login so the JWT carries it. */
  async function registerWithRole(role: 'admin' | 'superadmin'): Promise<{ id: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: role });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, token: login.body.data.tokens.accessToken };
  }

  it('is superadmin-only: a plain user AND a plain admin both get 403', async () => {
    const target = await registerUser();
    const send = { target: { kind: 'user', userId: target.id }, title: 'Hi', body: 'Ping' };

    const user = await registerUser();
    const admin = await registerWithRole('admin');

    const asUser = await request(app)
      .post('/api/notifications/operator/send')
      .set({ Authorization: `Bearer ${user.token}` })
      .send(send);
    expect(asUser.status).toBe(403);

    const asAdmin = await request(app)
      .post('/api/notifications/operator/send')
      .set({ Authorization: `Bearer ${admin.token}` })
      .send(send);
    expect(asAdmin.status).toBe(403);
  });

  it('superadmin sends to one user: 202, notification row created, audit-logged', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();

    const res = await request(app)
      .post('/api/notifications/operator/send')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ target: { kind: 'user', userId: target.id }, title: 'Service notice', body: 'Migrated' });

    expect(res.status).toBe(202);
    expect(res.body.data.target).toBe('user');
    expect(res.body.data.recipients).toBe(1);

    // A notification row was created for the target through the pipeline. (May be
    // delivered or quiet-hours-held depending on real wall-clock; either way the
    // audit + response are asserted. The row-created guarantee is proven
    // deterministically in the service-level test below with an injected clock.)
    const audit = await sql<
      { action: string; actor_user_id: string; target_user_id: string; metadata: Record<string, unknown> }[]
    >`SELECT action, actor_user_id, target_user_id, metadata FROM admin_audit_log WHERE action = 'operator_notify'`;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(superadmin.id);
    expect(audit[0]!.target_user_id).toBe(target.id);
    expect(audit[0]!.metadata).toMatchObject({ target: 'user', recipients: 1 });
  });

  it('service: single-user send creates the notification row (injected daytime clock)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();

    await sendOperatorNotification(
      superadmin.id,
      { target: { kind: 'user', userId: target.id }, title: 'Hello', body: 'World' },
      { now: NOON },
    );

    const rows = await sql<{ user_id: string; trigger: string; title: string }[]>`
      SELECT user_id, trigger, title FROM notifications WHERE user_id = ${target.id}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.trigger).toBe('insight');
    expect(rows[0]!.title).toBe('Hello');
  });

  it('service: broadcast creates one row per user and is idempotent on the batch id', async () => {
    const superadmin = await registerWithRole('superadmin');
    const u1 = await registerUser();
    const u2 = await registerUser();
    const u3 = await registerUser();
    const allIds = [superadmin.id, u1.id, u2.id, u3.id];

    const batchId = randomUUID();
    const first = await sendOperatorNotification(
      superadmin.id,
      { target: { kind: 'broadcast' }, title: 'All-hands', body: 'Heads up' },
      { now: NOON, batchId },
    );
    expect(first.recipients).toBe(allIds.length);

    const afterFirst = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications`;
    expect(afterFirst[0]!.n).toBe(allIds.length);

    // Re-run the SAME batch id → the idempotent delivery key means zero dupes.
    await sendOperatorNotification(
      superadmin.id,
      { target: { kind: 'broadcast' }, title: 'All-hands', body: 'Heads up' },
      { now: NOON, batchId },
    );
    const afterSecond = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications`;
    expect(afterSecond[0]!.n).toBe(allIds.length);

    // Broadcast writes exactly one audit row per send (targetUserId null).
    const audit = await sql<{ target_user_id: string | null; metadata: Record<string, unknown> }[]>`
      SELECT target_user_id, metadata FROM admin_audit_log WHERE action = 'operator_notify'`;
    expect(audit).toHaveLength(2);
    expect(audit[0]!.target_user_id).toBeNull();
    expect(audit[0]!.metadata).toMatchObject({ target: 'broadcast', recipients: allIds.length });
  });
});
