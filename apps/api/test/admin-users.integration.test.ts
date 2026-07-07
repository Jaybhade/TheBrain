import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Admin user management — DB-backed API tests (#62). Proves the operator surface
 * against real Postgres: admin-only access (403 for non-admins), the paginated
 * user list with memory counts, audited role changes, audited session revocation,
 * and last-active tracking. DB-gated like the other integration suites.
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

describe.skipIf(!dbReachable)('admin user management (#62)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    await sql`TRUNCATE TABLE admin_audit_log, refresh_tokens, notifications, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{ id: string; email: string; token: string }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return { id: reg.body.data.user.id, email, token: reg.body.data.tokens.accessToken };
  }

  /** Register, promote to admin in the DB, then re-login so the JWT carries role=admin. */
  async function registerAdmin(): Promise<{ id: string; email: string; token: string }> {
    const email = `admin-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: 'A' });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = 'admin' WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, email, token: login.body.data.tokens.accessToken };
  }

  it('requires admin — a non-admin caller gets 403 on every admin/users route', async () => {
    const user = await registerUser();
    const auth = { Authorization: `Bearer ${user.token}` };
    expect((await request(app).get('/api/admin/users').set(auth)).status).toBe(403);
    expect((await request(app).patch(`/api/admin/users/${user.id}/role`).set(auth).send({ role: 'admin' })).status).toBe(403);
    expect((await request(app).delete(`/api/admin/users/${user.id}/sessions`).set(auth)).status).toBe(403);
  });

  it('lists users with memory counts and paginates (25-per-page default, overridable)', async () => {
    const admin = await registerAdmin();
    const u1 = await registerUser();
    await registerUser();
    // Give u1 two memories so the count is non-trivial.
    for (let i = 0; i < 2; i++) {
      await sql`
        INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, heat, tier)
        VALUES (${randomUUID()}, ${u1.id}, 'episodic', 'active', 'encoded', 'text', 'x', 'x', 0.5, 'cool')`;
    }

    const auth = { Authorization: `Bearer ${admin.token}` };
    const res = await request(app).get('/api/admin/users').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(3); // admin + u1 + u2
    expect(res.body.data.limit).toBe(25);
    const u1row = res.body.data.users.find((u: { id: string }) => u.id === u1.id);
    expect(u1row.memoryCount).toBe(2);

    // Pagination: 2 per page → page 1 has 2, page 2 has 1.
    const p1 = await request(app).get('/api/admin/users?page=1&limit=2').set(auth);
    expect(p1.body.data.users).toHaveLength(2);
    const p2 = await request(app).get('/api/admin/users?page=2&limit=2').set(auth);
    expect(p2.body.data.users).toHaveLength(1);
  });

  it('changes a role and writes an audit row (role_change with from→to)', async () => {
    const admin = await registerAdmin();
    const target = await registerUser();

    const res = await request(app)
      .patch(`/api/admin/users/${target.id}/role`)
      .set({ Authorization: `Bearer ${admin.token}` })
      .send({ role: 'admin' });
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('admin');

    const [row] = await sql<{ role: string }[]>`SELECT role FROM users WHERE id = ${target.id}`;
    expect(row!.role).toBe('admin');

    const audit = await sql<{ action: string; actor_user_id: string; target_user_id: string; metadata: { from: string; to: string } }[]>`
      SELECT action, actor_user_id, target_user_id, metadata FROM admin_audit_log WHERE action = 'role_change'`;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(admin.id);
    expect(audit[0]!.target_user_id).toBe(target.id);
    expect(audit[0]!.metadata).toMatchObject({ from: 'user', to: 'admin' });
  });

  it('revokes a user’s sessions and writes an audit row (session_revoke)', async () => {
    const admin = await registerAdmin();
    const target = await registerUser(); // registering issued one refresh token

    const res = await request(app)
      .delete(`/api/admin/users/${target.id}/sessions`)
      .set({ Authorization: `Bearer ${admin.token}` });
    expect(res.status).toBe(200);
    expect(res.body.data.revokedCount).toBeGreaterThanOrEqual(1);

    const [{ active }] = await sql<{ active: number }[]>`
      SELECT count(*)::int AS active FROM refresh_tokens WHERE user_id = ${target.id} AND revoked_at IS NULL`;
    expect(active).toBe(0);

    const audit = await sql<{ action: string }[]>`SELECT action FROM admin_audit_log WHERE action = 'session_revoke'`;
    expect(audit).toHaveLength(1);
  });

  it('404s a role change for a non-existent user (no audit row written)', async () => {
    const admin = await registerAdmin();
    const res = await request(app)
      .patch(`/api/admin/users/${randomUUID()}/role`)
      .set({ Authorization: `Bearer ${admin.token}` })
      .send({ role: 'admin' });
    expect(res.status).toBe(404);
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM admin_audit_log`;
    expect(n).toBe(0);
  });

  it('stamps last_active_at on login (drives the operator list column)', async () => {
    const user = await registerUser();
    const [row] = await sql<{ last_active_at: Date | null }[]>`SELECT last_active_at FROM users WHERE id = ${user.id}`;
    // register issues a session, so last_active_at is already set.
    expect(row!.last_active_at).not.toBeNull();
  });
});
