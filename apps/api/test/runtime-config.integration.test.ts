import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * DB-backed runtime config (#254, epic #90). Operator-tunable system knobs with
 * audit. Acceptance criteria proven here:
 *
 *  (AC1) A superadmin PATCH changes LIVE behaviour without a restart: lower the
 *        notification token-bucket capacity to 1, then run the delivery pipeline
 *        twice for one user — the first push delivers (spends the one token) and
 *        the second is DIVERTED to the digest sink (bucket empty). The pipeline
 *        honoured the new cap, read through the config service (no restart, no
 *        injected bucket).
 *  (AC2) An invalid value is rejected at the boundary by the per-key zod schema
 *        (capacity 0 → 400), and nothing is persisted.
 *  (AC3) Every change writes ONE `config_change` audit row with before/after and
 *        the actor.
 *  (AC4) The routes are SUPERADMIN-only: an `admin` and a plain `user` get 403.
 *
 * DB-gated like the other integration suites; skips when Postgres is unreachable.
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

// Local noon in UTC — well OUTSIDE the default 22→8 quiet window, so a
// non-INTERRUPT push is gated ONLY by the token bucket (the knob under test).
const NOON = new Date('2026-07-07T12:00:00.000Z');

describe.skipIf(!dbReachable)('DB-backed runtime config (#254)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let deliverNotification: typeof import('../src/modules/notifications/delivery.js')['deliverNotification'];
  let defaultTokenBucket: typeof import('../src/modules/notifications/token-bucket.js')['defaultTokenBucket'];
  let configService: typeof import('../src/platform/config/config.service.js')['configService'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    deliverNotification = (await import('../src/modules/notifications/delivery.js')).deliverNotification;
    defaultTokenBucket = (await import('../src/modules/notifications/token-bucket.js')).defaultTokenBucket;
    configService = (await import('../src/platform/config/config.service.js')).configService;
    await sql`TRUNCATE TABLE admin_audit_log, system_config, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    // A fresh process: empty in-memory bucket + config cache so each test starts
    // from the code defaults, not a sibling test's overrides.
    defaultTokenBucket.reset();
    configService.resetCache();
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerWithRole(role: 'user' | 'admin' | 'superadmin'): Promise<{ id: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: role[0]!.toUpperCase() });
    const id = reg.body.data.user.id as string;
    if (role !== 'user') await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, token: login.body.data.tokens.accessToken };
  }

  async function userWithDevice(): Promise<string> {
    const [u] = await sql<{ id: string }[]>`
      INSERT INTO users (email, display_name, password_hash)
      VALUES (${`u-${randomUUID()}@test.local`}, 'U', 'x') RETURNING id`;
    const userId = u!.id;
    const notificationsRepository = (await import('../src/modules/notifications/notifications.repository.js')).notificationsRepository;
    await notificationsRepository.registerToken(userId, `ExponentPushToken[${randomUUID()}]`, 'ios');
    return userId;
  }

  // ── AC1 — a PATCH changes live delivery behaviour without a restart ──────────
  it('(AC1) lowering token-bucket capacity is honoured live by the delivery pipeline', async () => {
    const superadmin = await registerWithRole('superadmin');

    const patch = await request(app)
      .patch('/api/admin/config')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ key: 'notifications.tokenBucket', value: { capacity: 1, refillPerHour: 4 } });
    expect(patch.status).toBe(200);
    expect(patch.body.data.value).toEqual({ capacity: 1, refillPerHour: 4 });

    const userId = await userWithDevice();
    const base = {
      userId,
      trigger: 'time' as const,
      // NON-INTERRUPT so the token bucket applies; NOON is outside quiet hours.
      notificationClass: 'TIMELY' as const,
      title: 'ping',
      body: 'b',
      memoryId: null,
      deliverAt: NOON,
    };
    // Deterministic: fixed clock at local noon + a fixed tz so the ONLY gate is
    // the token bucket, whose capacity we just set to 1 via config (no injected
    // tryConsumeToken — the real config-driven path runs).
    const deps = { now: NOON, tzForUser: async () => 'UTC' } as const;

    const first = await deliverNotification({ ...base, deliveryKey: `cfg:${randomUUID()}` }, deps);
    const second = await deliverNotification({ ...base, deliveryKey: `cfg:${randomUUID()}` }, deps);

    // Capacity 1: the first spends the only token and delivers; the second finds
    // the bucket empty and is diverted to the digest sink.
    expect(first.delivered).toBe(true);
    expect(second.delivered).toBe(false);
    expect(second.digested).toBe(true);
  });

  // ── AC2 — invalid values rejected at the boundary by the per-key zod schema ──
  it('(AC2) rejects an invalid value (capacity 0) with 400 and persists nothing', async () => {
    const superadmin = await registerWithRole('superadmin');
    const res = await request(app)
      .patch('/api/admin/config')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ key: 'notifications.tokenBucket', value: { capacity: 0, refillPerHour: 4 } });
    expect(res.status).toBe(400);
    const rows = await sql`SELECT key FROM system_config`;
    expect(rows).toHaveLength(0);
  });

  it('(AC2) rejects an unknown key at the boundary (400)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const res = await request(app)
      .patch('/api/admin/config')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ key: 'heat.halfLife', value: { anything: 1 } });
    expect(res.status).toBe(400);
  });

  // ── AC3 — every change writes ONE audit row with before/after + actor ────────
  it('(AC3) a change writes one config_change audit row with before/after and actor', async () => {
    const superadmin = await registerWithRole('superadmin');
    const res = await request(app)
      .patch('/api/admin/config')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ key: 'recall.confidenceBands', value: { answer: 0.8, miss: 0.5 } });
    expect(res.status).toBe(200);

    const rows = await sql<{ actor_user_id: string; target_ref: string; metadata: { before: unknown; after: unknown; key: string } }[]>`
      SELECT actor_user_id, target_ref, metadata FROM admin_audit_log WHERE action = 'config_change'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_user_id).toBe(superadmin.id);
    expect(rows[0]!.target_ref).toBe('recall.confidenceBands');
    expect(rows[0]!.metadata.before).toEqual({ answer: 0.75, miss: 0.45 }); // code default
    expect(rows[0]!.metadata.after).toEqual({ answer: 0.8, miss: 0.5 });
  });

  // ── AC4 — superadmin-only routes ─────────────────────────────────────────────
  it('(AC4) GET/PATCH /admin/config are superadmin-only (admin and user get 403)', async () => {
    const admin = await registerWithRole('admin');
    const user = await registerWithRole('user');
    const superadmin = await registerWithRole('superadmin');

    for (const t of [admin.token, user.token]) {
      const g = await request(app).get('/api/admin/config').set({ Authorization: `Bearer ${t}` });
      expect(g.status).toBe(403);
      const p = await request(app)
        .patch('/api/admin/config')
        .set({ Authorization: `Bearer ${t}` })
        .send({ key: 'notifications.tokenBucket', value: { capacity: 5, refillPerHour: 4 } });
      expect(p.status).toBe(403);
    }

    // Superadmin GET lists every allowlisted knob with its default.
    const ok = await request(app).get('/api/admin/config').set({ Authorization: `Bearer ${superadmin.token}` });
    expect(ok.status).toBe(200);
    const keys = (ok.body.data.entries as { key: string }[]).map((e) => e.key).sort();
    expect(keys).toEqual(
      [
        'app.minSupportedVersion',
        'app.recommendedVersion',
        'notifications.quietHours.default',
        'notifications.tokenBucket',
        'recall.confidenceBands',
      ].sort(),
    );
  });
});
