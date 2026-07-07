import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Meta client-config + mobile version gate (#263, epic #90). Acceptance criteria
 * proven here:
 *
 *  (AC-endpoint) `GET /meta/client-config` requires NO auth and returns exactly
 *        `{ minSupportedVersion, recommendedVersion }` — nothing user-specific.
 *  (AC-config)  The two version floors are editable via the runtime-config allowlist
 *        (#254): a superadmin PATCH is honoured LIVE by the public endpoint (read
 *        through the config service, no restart), and the change is audited (#255).
 *  (AC-defaults) With no override the endpoint returns the code defaults.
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

describe.skipIf(!dbReachable)('meta /client-config + version gate (#263)', () => {
  let app: import('express').Express;
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let configService: (typeof import('../src/platform/config/config.service.js'))['configService'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    configService = (await import('../src/platform/config/config.service.js')).configService;
    await sql`TRUNCATE TABLE admin_audit_log, system_config, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    configService.resetCache();
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerSuperadmin(): Promise<string> {
    const email = `sa-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'S' });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = 'superadmin' WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    return login.body.data.tokens.accessToken as string;
  }

  // ── the endpoint is public and leaks nothing user-specific ───────────────────
  it('(AC-endpoint) GET /meta/client-config needs no auth and returns only the two floors', async () => {
    const res = await request(app).get('/api/meta/client-config'); // NO Authorization header
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    // Exactly the two keys — no user id, email, session, or any per-user field.
    expect(Object.keys(res.body.data).sort()).toEqual(['minSupportedVersion', 'recommendedVersion']);
    expect(typeof res.body.data.minSupportedVersion).toBe('string');
    expect(typeof res.body.data.recommendedVersion).toBe('string');
  });

  // ── defaults when nothing is overridden ──────────────────────────────────────
  it('(AC-defaults) returns the code defaults when no operator override exists', async () => {
    const res = await request(app).get('/api/meta/client-config');
    expect(res.status).toBe(200);
    // Code defaults from CONFIG_REGISTRY — a fresh install gates nothing.
    expect(res.body.data).toEqual({ minSupportedVersion: '0.1.0', recommendedVersion: '0.1.0' });
  });

  // ── operator PATCH is honoured LIVE by the public endpoint, and audited ───────
  it('(AC-config) a superadmin bump of minSupportedVersion is served live and audited', async () => {
    const token = await registerSuperadmin();

    const patch = await request(app)
      .patch('/api/admin/config')
      .set({ Authorization: `Bearer ${token}` })
      .send({ key: 'app.minSupportedVersion', value: '1.2.0' });
    expect(patch.status).toBe(200);
    expect(patch.body.data.value).toBe('1.2.0');

    // The unauthenticated endpoint reflects the change with no restart.
    const res = await request(app).get('/api/meta/client-config');
    expect(res.status).toBe(200);
    expect(res.body.data.minSupportedVersion).toBe('1.2.0');

    // Exactly one config_change audit row, before/after + actor recorded.
    const rows = await sql<{ target_ref: string; metadata: { before: unknown; after: unknown } }[]>`
      SELECT target_ref, metadata FROM admin_audit_log WHERE action = 'config_change'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.target_ref).toBe('app.minSupportedVersion');
    expect(rows[0]!.metadata.before).toBe('0.1.0');
    expect(rows[0]!.metadata.after).toBe('1.2.0');
  });

  // ── invalid version rejected at the boundary ─────────────────────────────────
  it('(AC-config) rejects a non-semver version with 400 and persists nothing', async () => {
    const token = await registerSuperadmin();
    const res = await request(app)
      .patch('/api/admin/config')
      .set({ Authorization: `Bearer ${token}` })
      .send({ key: 'app.recommendedVersion', value: 'v1.2' });
    expect(res.status).toBe(400);
    const rows = await sql`SELECT key FROM system_config`;
    expect(rows).toHaveLength(0);
  });
});
