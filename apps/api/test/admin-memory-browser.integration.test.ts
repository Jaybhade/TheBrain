import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Operator cross-user memory browser — DB-backed API tests (#253, epic #90).
 *
 * This is the ONE sanctioned exception to the user-isolation invariant (§2.1),
 * so the security properties are asserted directly against real Postgres:
 *   (a) a SUPERADMIN can list/read ANOTHER user's memories via the new path,
 *       and every access writes an admin_audit_log row;
 *   (b) an `admin` gets 403 (superadmin-only, NOT admin);
 *   (c) a plain `user` gets 403;
 *   (d) the EXISTING owner-scoped memory endpoints still return 404 cross-user
 *       (isolation intact — no regression);
 *   (e) private memories come back redacted (fence, §2.2).
 * DB-gated like the other integration suites.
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

describe.skipIf(!dbReachable)('admin cross-user memory browser (#253)', () => {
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

  /** Register, set `role` in the DB, then re-login so the JWT carries the role. */
  async function registerWithRole(role: 'admin' | 'superadmin'): Promise<{ id: string; email: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: role[0]!.toUpperCase() });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, email, token: login.body.data.tokens.accessToken };
  }

  async function insertMemory(userId: string, opts: { text?: string; isPrivate?: boolean; tier?: string } = {}): Promise<string> {
    const id = randomUUID();
    const text = opts.text ?? 'a memory';
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary, heat, tier, is_private)
      VALUES (${id}, ${userId}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text + ' summary'}, 0.5, ${opts.tier ?? 'cool'}, ${opts.isPrivate ?? false})`;
    return id;
  }

  it('(a) superadmin lists another user\'s memories and every access is audited', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    await insertMemory(target.id, { text: 'target note one' });
    await insertMemory(target.id, { text: 'target note two' });

    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${target.id}/memories`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.userId).toBe(target.id);
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.memories).toHaveLength(2);
    expect(res.body.data.memories.map((m: { text: string }) => m.text)).toContain('target note one');

    // Every cross-user read writes an audit row: operator, target, action.
    const listAudit = await sql<{ actor_user_id: string; target_user_id: string; metadata: { total: number } }[]>`
      SELECT actor_user_id, target_user_id, metadata FROM admin_audit_log WHERE action = 'memory_list_view'`;
    expect(listAudit).toHaveLength(1);
    expect(listAudit[0]!.actor_user_id).toBe(superadmin.id);
    expect(listAudit[0]!.target_user_id).toBe(target.id);
    expect(listAudit[0]!.metadata.total).toBe(2);
  });

  it('(a) superadmin reads a single memory of another user, audited (memory_detail_view)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const memId = await insertMemory(target.id, { text: 'detail me' });

    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${target.id}/memories/${memId}`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(memId);
    expect(res.body.data.text).toBe('detail me');
    expect(res.body.data.redacted).toBe(false);

    const detailAudit = await sql<{ actor_user_id: string; target_user_id: string; metadata: { memoryId: string } }[]>`
      SELECT actor_user_id, target_user_id, metadata FROM admin_audit_log WHERE action = 'memory_detail_view'`;
    expect(detailAudit).toHaveLength(1);
    expect(detailAudit[0]!.actor_user_id).toBe(superadmin.id);
    expect(detailAudit[0]!.target_user_id).toBe(target.id);
    expect(detailAudit[0]!.metadata.memoryId).toBe(memId);
  });

  it('(e) private memories are redacted — content dropped, flagged, and NOT leaked', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    await insertMemory(target.id, { text: 'my secret diary', isPrivate: true });

    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${target.id}/memories`).set(auth);
    expect(res.status).toBe(200);
    const [view] = res.body.data.memories;
    expect(view.isPrivate).toBe(true);
    expect(view.redacted).toBe(true);
    expect(view.text).toBeNull();
    expect(view.summary).toBeNull();
    // The private content never appears anywhere in the serialized response.
    expect(JSON.stringify(res.body)).not.toContain('my secret diary');
  });

  it('(b) an admin (not superadmin) gets 403 on the cross-user browser', async () => {
    const admin = await registerWithRole('admin');
    const target = await registerUser();
    const memId = await insertMemory(target.id);

    const auth = { Authorization: `Bearer ${admin.token}` };
    expect((await request(app).get(`/api/admin/users/${target.id}/memories`).set(auth)).status).toBe(403);
    expect((await request(app).get(`/api/admin/users/${target.id}/memories/${memId}`).set(auth)).status).toBe(403);

    // A denied access must NOT have been audited (nothing was read).
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action IN ('memory_list_view', 'memory_detail_view')`;
    expect(n).toBe(0);
  });

  it('(c) a plain user gets 403 on the cross-user browser', async () => {
    const user = await registerUser();
    const target = await registerUser();
    const memId = await insertMemory(target.id);

    const auth = { Authorization: `Bearer ${user.token}` };
    expect((await request(app).get(`/api/admin/users/${target.id}/memories`).set(auth)).status).toBe(403);
    expect((await request(app).get(`/api/admin/users/${target.id}/memories/${memId}`).set(auth)).status).toBe(403);
  });

  it('(d) the OWNER-scoped memory endpoint still returns 404 cross-user (isolation intact)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const memId = await insertMemory(target.id, { text: 'owner-only note' });

    // The superadmin, hitting the OWNER-facing endpoint (scoped to the caller),
    // cannot see the target's memory — owner scoping is unchanged (§2.1).
    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const ownerFacing = await request(app).get(`/api/memory/${memId}`).set(auth);
    expect(ownerFacing.status).toBe(404);

    // But the dedicated cross-user path DOES surface it (proves the exception is
    // in the new path only, not a relaxation of the owner-scoped one).
    const crossUser = await request(app).get(`/api/admin/users/${target.id}/memories/${memId}`).set(auth);
    expect(crossUser.status).toBe(200);
    expect(crossUser.body.data.id).toBe(memId);
  });

  it('404s the cross-user list for a non-existent target user (no audit row)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${randomUUID()}/memories`).set(auth);
    expect(res.status).toBe(404);
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'memory_list_view'`;
    expect(n).toBe(0);
  });
});
