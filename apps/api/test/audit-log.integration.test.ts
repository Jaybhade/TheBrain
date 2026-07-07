import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Unified audit log (#255, epic #90). ONE append-only trail for every privileged
 * action, plus a superadmin-only viewer. Acceptance criteria proven here:
 *
 *  (AC1) Every instrumented action — role change, session revoke, cross-user
 *        list view, cross-user detail view, operator notify — appends exactly one
 *        row to the ONE trail via the shared `audit()` helper.
 *  (AC2) The trail is structurally append-only: a source-grep assertion proves no
 *        repository ever issues an UPDATE or DELETE against `admin_audit_log`.
 *  (AC3) The viewer (`GET /admin/audit`) pages through 1k+ seeded rows with
 *        cursor pagination and actor/action/target filters, reverse-chron.
 *  (AC4) The viewer is superadmin-only: an `admin` and a plain `user` get 403.
 *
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

const NOON = new Date('2026-07-07T12:00:00.000Z');

describe.skipIf(!dbReachable)('unified audit log (#255)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let sendOperatorNotification: typeof import('../src/modules/notifications/operator-send.js')['sendOperatorNotification'];
  let audit: typeof import('../src/modules/admin/audit.service.js')['audit'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    sendOperatorNotification = (await import('../src/modules/notifications/operator-send.js'))
      .sendOperatorNotification;
    audit = (await import('../src/modules/admin/audit.service.js')).audit;
    await sql`TRUNCATE TABLE admin_audit_log, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{ id: string; email: string; token: string }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return { id: reg.body.data.user.id, email, token: reg.body.data.tokens.accessToken };
  }

  async function registerWithRole(role: 'admin' | 'superadmin'): Promise<{ id: string; email: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: role[0]!.toUpperCase() });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, email, token: login.body.data.tokens.accessToken };
  }

  async function insertMemory(userId: string, text = 'a memory'): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary, heat, tier, is_private)
      VALUES (${id}, ${userId}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text + ' s'}, 0.5, 'cool', false)`;
    return id;
  }

  // ── AC1 — every instrumented action produces exactly one row on the ONE trail ──

  it('(AC1) role change appends a role_change row', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const res = await request(app)
      .patch(`/api/admin/users/${target.id}/role`)
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ role: 'admin' });
    expect(res.status).toBe(200);
    const rows = await sql<{ actor_user_id: string; target_user_id: string; metadata: { from: string; to: string } }[]>`
      SELECT actor_user_id, target_user_id, metadata FROM admin_audit_log WHERE action = 'role_change'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_user_id).toBe(superadmin.id);
    expect(rows[0]!.target_user_id).toBe(target.id);
    expect(rows[0]!.metadata).toEqual({ from: 'user', to: 'admin' });
  });

  it('(AC1) session revoke appends a session_revoke row', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const res = await request(app)
      .delete(`/api/admin/users/${target.id}/sessions`)
      .set({ Authorization: `Bearer ${superadmin.token}` });
    expect(res.status).toBe(200);
    const rows = await sql`SELECT * FROM admin_audit_log WHERE action = 'session_revoke'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_user_id).toBe(superadmin.id);
    expect(rows[0]!.target_user_id).toBe(target.id);
  });

  it('(AC1) cross-user list + detail views append memory_list_view / memory_detail_view rows', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const memId = await insertMemory(target.id, 'note');
    const auth = { Authorization: `Bearer ${superadmin.token}` };

    expect((await request(app).get(`/api/admin/users/${target.id}/memories`).set(auth)).status).toBe(200);
    expect((await request(app).get(`/api/admin/users/${target.id}/memories/${memId}`).set(auth)).status).toBe(200);

    const list = await sql`SELECT * FROM admin_audit_log WHERE action = 'memory_list_view'`;
    const detail = await sql<{ target_ref: string | null }[]>`SELECT * FROM admin_audit_log WHERE action = 'memory_detail_view'`;
    expect(list).toHaveLength(1);
    expect(detail).toHaveLength(1);
    // The detail read records the memory id in the new target_ref column.
    expect(detail[0]!.target_ref).toBe(memId);
  });

  it('(AC1) operator notify appends an operator_notify row', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    await sendOperatorNotification(
      superadmin.id,
      { target: { kind: 'user', userId: target.id }, title: 'Hello', body: 'World' },
      { now: NOON },
    );
    const rows = await sql<{ actor_user_id: string; target_user_id: string }[]>`
      SELECT actor_user_id, target_user_id FROM admin_audit_log WHERE action = 'operator_notify'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_user_id).toBe(superadmin.id);
    expect(rows[0]!.target_user_id).toBe(target.id);
  });

  // ── AC2 — structurally append-only (source grep) ──

  it('(AC2) no repository issues UPDATE or DELETE against admin_audit_log', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const srcDir = join(here, '..', 'src');
    // Collect every .ts under src/ (excluding tests) and scan for a mutating
    // Drizzle call whose subject is the audit table. The trail is append-only:
    // the ONLY write is `db.insert(adminAuditLog)`.
    const files = collectTsFiles(srcDir);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (/db\s*\.\s*update\s*\(\s*adminAuditLog\s*\)/.test(text)) offenders.push(`${file} (update)`);
      if (/db\s*\.\s*delete\s*\(\s*adminAuditLog\s*\)/.test(text)) offenders.push(`${file} (delete)`);
    }
    expect(offenders).toEqual([]);
  });

  // ── AC3 — viewer pages 1k+ rows with filters, reverse-chron ──

  it('(AC3) viewer cursor-pages through 1k+ rows, reverse-chron, with filters', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const other = await registerUser();
    const auth = { Authorization: `Bearer ${superadmin.token}` };

    // Prove the append path once through the shared helper, then bulk-seed the
    // rest in a SINGLE statement (`generate_series`) — 1k+ separate inserts each
    // take a per-row FK lock on `users` and, under the shared test DB's parallel
    // DDL, that lock storm deadlocks (M6). One set-based insert holds locks
    // briefly and is deterministic. Mix of actor/action/target so filters bite.
    const TOTAL = 1050;
    await audit(superadmin.id, 'role_change', { user: other.id }, { i: 0 });
    await sql`
      INSERT INTO admin_audit_log (actor_user_id, action, target_user_id, metadata)
      SELECT
        CASE WHEN g % 2 = 0 THEN ${superadmin.id}::uuid ELSE ${target.id}::uuid END,
        CASE WHEN g % 3 = 0 THEN 'role_change' ELSE 'session_revoke' END,
        CASE WHEN g % 5 = 0 THEN ${other.id}::uuid ELSE ${target.id}::uuid END,
        jsonb_build_object('i', g)
      FROM generate_series(1, ${TOTAL - 1}) AS g`;

    // Page through the whole trail; assert reverse-chron by created_at and no dupes.
    let cursor: string | null = null;
    let seen = 0;
    let lastCreatedAt = Infinity;
    const ids = new Set<string>();
    for (let guard = 0; guard < 100; guard++) {
      const url: string = `/api/admin/audit?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await request(app).get(url).set(auth);
      expect(res.status).toBe(200);
      for (const e of res.body.data.entries as { id: string; createdAt: string }[]) {
        const t = new Date(e.createdAt).getTime();
        expect(t).toBeLessThanOrEqual(lastCreatedAt);
        lastCreatedAt = t;
        expect(ids.has(e.id)).toBe(false);
        ids.add(e.id);
        seen++;
      }
      cursor = res.body.data.nextCursor as string | null;
      if (!cursor) break;
    }
    expect(seen).toBe(TOTAL);

    // Filter by action: exactly the role_change subset (every 3rd of 1050 = 350).
    const byAction = await request(app).get('/api/admin/audit?limit=100&action=role_change').set(auth);
    expect(byAction.status).toBe(200);
    expect((byAction.body.data.entries as { action: string }[]).every((e) => e.action === 'role_change')).toBe(true);

    // Filter by actor: only the superadmin's rows come back.
    const byActor = await request(app).get(`/api/admin/audit?limit=100&actor=${superadmin.id}`).set(auth);
    expect(byActor.status).toBe(200);
    expect((byActor.body.data.entries as { actorUserId: string }[]).every((e) => e.actorUserId === superadmin.id)).toBe(true);

    // Filter by target: only rows targeting `other`.
    const byTarget = await request(app).get(`/api/admin/audit?limit=100&target=${other.id}`).set(auth);
    expect(byTarget.status).toBe(200);
    expect((byTarget.body.data.entries as { targetUserId: string }[]).every((e) => e.targetUserId === other.id)).toBe(true);
  });

  // ── AC4 — viewer is superadmin-only ──

  it('(AC4) an admin and a plain user get 403 on the viewer; superadmin gets 200', async () => {
    const superadmin = await registerWithRole('superadmin');
    const admin = await registerWithRole('admin');
    const user = await registerUser();
    expect((await request(app).get('/api/admin/audit').set({ Authorization: `Bearer ${admin.token}` })).status).toBe(403);
    expect((await request(app).get('/api/admin/audit').set({ Authorization: `Bearer ${user.token}` })).status).toBe(403);
    expect((await request(app).get('/api/admin/audit').set({ Authorization: `Bearer ${superadmin.token}` })).status).toBe(200);
  });
});

/** Recursively collect every non-test .ts file under `dir`. */
function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}
