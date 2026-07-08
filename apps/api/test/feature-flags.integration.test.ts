import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Feature flags + A/B experiments (#264, epic #90). Acceptance criteria proven here
 * against the real DB + real HTTP surface:
 *
 *  (AC-crud)      Flag CRUD is SUPERADMIN-only (an admin and a plain user get 403)
 *                 and every change writes ONE `flag_change` audit row (#255).
 *  (AC-kill)      The kill switch (enabled=false) forces OFF for everyone even at
 *                 100% rollout — proven live through the public snapshot.
 *  (AC-allowlist) An allowlisted user is IN at 0% rollout; a non-allowlisted user OUT.
 *  (AC-exposure)  The FIRST evaluation per (user, flag) logs exactly ONE exposure row
 *                 even under CONCURRENT asks (idempotent ON CONFLICT DO NOTHING).
 *  (AC-consumer)  Evaluating a flag logs exposures and per-variant counts appear in
 *                 /admin/stats. No product feature is gated behind a flag (per user
 *                 preference), so the infra is exercised by direct evaluation.
 *  (AC-snapshot)  GET /meta/client-config returns the caller's evaluated flag snapshot
 *                 when authenticated, and none when anonymous (bucketing server-side).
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

describe.skipIf(!dbReachable)('feature flags + A/B experiments (#264)', () => {
  let app: import('express').Express;
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let flagsService: (typeof import('../src/platform/flags/index.js'))['flagsService'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    flagsService = (await import('../src/platform/flags/index.js')).flagsService;
    await sql`TRUNCATE TABLE flag_exposures, feature_flags, admin_audit_log, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    flagsService.resetCache();
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerWithRole(role: 'user' | 'admin' | 'superadmin'): Promise<{ id: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: role[0]!.toUpperCase() });
    const id = reg.body.data.user.id as string;
    if (role !== 'user') await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, token: login.body.data.tokens.accessToken };
  }

  /** A bare user row without going through the auth flow (for allowlist/exposure ids). */
  async function bareUser(): Promise<string> {
    const [u] = await sql<{ id: string }[]>`
      INSERT INTO users (email, display_name, password_hash)
      VALUES (${`u-${randomUUID()}@test.local`}, 'U', 'x') RETURNING id`;
    return u!.id;
  }

  // ── AC-crud — superadmin-only + audited ──────────────────────────────────────
  it('(AC-crud) flag CRUD is superadmin-only; admin and user get 403', async () => {
    const admin = await registerWithRole('admin');
    const user = await registerWithRole('user');
    const superadmin = await registerWithRole('superadmin');

    for (const t of [admin.token, user.token]) {
      const list = await request(app).get('/api/admin/flags').set({ Authorization: `Bearer ${t}` });
      expect(list.status).toBe(403);
      const put = await request(app)
        .put('/api/admin/flags/test.flag')
        .set({ Authorization: `Bearer ${t}` })
        .send({ enabled: true, rolloutPct: 50 });
      expect(put.status).toBe(403);
      const del = await request(app).delete('/api/admin/flags/test.flag').set({ Authorization: `Bearer ${t}` });
      expect(del.status).toBe(403);
    }

    const created = await request(app)
      .put('/api/admin/flags/test.flag')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ description: 'x', enabled: true, rolloutPct: 50, variants: ['a', 'b'], allowlist: [] });
    expect(created.status).toBe(200);
    expect(created.body.data.key).toBe('test.flag');
    expect(created.body.data.rolloutPct).toBe(50);
  });

  it('(AC-crud) each flag change writes one flag_change audit row with before/after + actor', async () => {
    const superadmin = await registerWithRole('superadmin');
    const put = await request(app)
      .put('/api/admin/flags/test.flag')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 30 });
    expect(put.status).toBe(200);

    const rows = await sql<{ actor_user_id: string; target_ref: string; metadata: { op: string; before: unknown; after: { rolloutPct: number } } }[]>`
      SELECT actor_user_id, target_ref, metadata FROM admin_audit_log WHERE action = 'flag_change'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_user_id).toBe(superadmin.id);
    expect(rows[0]!.target_ref).toBe('test.flag');
    expect(rows[0]!.metadata.op).toBe('create');
    expect(rows[0]!.metadata.before).toBeNull();
    expect(rows[0]!.metadata.after.rolloutPct).toBe(30);
  });

  it('(AC-crud) rejects an invalid rollout at the boundary (400) and a bad key (400)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const bad = await request(app)
      .put('/api/admin/flags/test.flag')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 150 });
    expect(bad.status).toBe(400);
    const badKey = await request(app)
      .put('/api/admin/flags/Bad Key!')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 10 });
    expect(badKey.status).toBe(400);
    const rows = await sql`SELECT key FROM feature_flags`;
    expect(rows).toHaveLength(0);
  });

  // ── AC-kill — kill switch wins over everything (proven live via snapshot) ─────
  it('(AC-kill) enabled=false forces OFF for everyone even at 100% rollout', async () => {
    const superadmin = await registerWithRole('superadmin');
    await request(app)
      .put('/api/admin/flags/kill.me')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: false, rolloutPct: 100, allowlist: [superadmin.id] });
    flagsService.resetCache();

    // Evaluated live for the superadmin via the authenticated snapshot.
    const snap = await request(app).get('/api/meta/client-config').set({ Authorization: `Bearer ${superadmin.token}` });
    expect(snap.status).toBe(200);
    expect(snap.body.data.flags['kill.me']).toBe(false);
  });

  // ── AC-allowlist — allowlist overrides percentage ────────────────────────────
  it('(AC-allowlist) an allowlisted user is IN at 0% rollout; others OUT', async () => {
    const superadmin = await registerWithRole('superadmin');
    const inUser = await bareUser();
    const outUser = await bareUser();
    await request(app)
      .put('/api/admin/flags/allow.test')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 0, allowlist: [inUser] });
    flagsService.resetCache();

    const inEval = await flagsService.evaluate(inUser, 'allow.test', new Date(), false);
    const outEval = await flagsService.evaluate(outUser, 'allow.test', new Date(), false);
    expect(inEval.enabled).toBe(true);
    expect(outEval.enabled).toBe(false);
  });

  // ── AC-exposure — exactly one exposure per (user, flag) under concurrency ─────
  it('(AC-exposure) concurrent evaluations log exactly one exposure row per (user, flag)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const uid = await bareUser();
    await request(app)
      .put('/api/admin/flags/expose.test')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 100, variants: ['a', 'b'] });
    flagsService.resetCache();

    // 25 concurrent evaluations (each fires an exposure log) for the SAME user.
    const now = new Date('2026-07-08T12:00:00.000Z');
    await Promise.all(Array.from({ length: 25 }, () => flagsService.evaluate(uid, 'expose.test', now, true)));
    // The fire-and-forget writes settle after the promises resolve; poll briefly.
    let rows = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM flag_exposures WHERE flag_key = 'expose.test'`;
    for (let i = 0; i < 20 && (rows[0]?.n ?? 0) < 1; i++) {
      await new Promise((r) => setTimeout(r, 25));
      rows = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM flag_exposures WHERE flag_key = 'expose.test'`;
    }
    expect(rows[0]!.n).toBe(1);
  });

  // ── AC-consumer — exposure logging + per-variant counts in /admin/stats ───────
  // No product feature is gated behind a flag (per user preference — the inform
  // feed ships its copy for everyone; see notifications.controller). The flag infra
  // still gets end-to-end coverage: evaluate directly, then read the A/B out of
  // /admin/stats.
  it('(AC-consumer) direct evaluation logs exposures; per-variant counts appear in /admin/stats', async () => {
    const superadmin = await registerWithRole('superadmin');
    // Turn the seeded inform.feedbackCopy flag on at 100% (variants control|warm).
    await request(app)
      .put('/api/admin/flags/inform.feedbackCopy')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 100, variants: ['control', 'warm'] });
    flagsService.resetCache();

    // Two users are evaluated directly → each gets a variant + logs an exposure.
    const now = new Date('2026-07-08T12:00:00.000Z');
    const u1 = await bareUser();
    const u2 = await bareUser();
    const v1 = await flagsService.evaluate(u1, 'inform.feedbackCopy', now, true);
    const v2 = await flagsService.evaluate(u2, 'inform.feedbackCopy', now, true);
    expect(['control', 'warm']).toContain(v1.variant);
    expect(['control', 'warm']).toContain(v2.variant);

    // Let the fire-and-forget exposure writes settle.
    let exposed = 0;
    for (let i = 0; i < 20 && exposed < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const c = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM flag_exposures WHERE flag_key = 'inform.feedbackCopy'`;
      exposed = c[0]?.n ?? 0;
    }
    expect(exposed).toBe(2);

    // The per-variant counts surface in /admin/stats.
    const stats = await request(app).get('/api/admin/stats').set({ Authorization: `Bearer ${superadmin.token}` });
    expect(stats.status).toBe(200);
    const flagStat = (stats.body.data.flagExposures as { key: string; total: number; byVariant: Record<string, number> }[])
      .find((f) => f.key === 'inform.feedbackCopy');
    expect(flagStat).toBeDefined();
    expect(flagStat!.total).toBe(2);
    // Every exposed user is bucketed under a variant label; counts sum to the total.
    const sum = Object.values(flagStat!.byVariant).reduce((a, b) => a + b, 0);
    expect(sum).toBe(2);
  });

  // ── AC-snapshot — /meta/client-config carries flags only when authenticated ──
  it('(AC-snapshot) client-config includes the flag snapshot when authed, none when anonymous', async () => {
    const user = await registerWithRole('user');
    const superadmin = await registerWithRole('superadmin');
    await request(app)
      .put('/api/admin/flags/snap.test')
      .set({ Authorization: `Bearer ${superadmin.token}` })
      .send({ enabled: true, rolloutPct: 100 });
    flagsService.resetCache();

    const anon = await request(app).get('/api/meta/client-config');
    expect(anon.status).toBe(200);
    expect(anon.body.data.flags).toBeUndefined();
    expect(Object.keys(anon.body.data).sort()).toEqual(['minSupportedVersion', 'recommendedVersion']);

    const authed = await request(app).get('/api/meta/client-config').set({ Authorization: `Bearer ${user.token}` });
    expect(authed.status).toBe(200);
    expect(authed.body.data.flags['snap.test']).toBe(true);
  });
});
