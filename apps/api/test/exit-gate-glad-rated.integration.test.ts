import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * "Glad it told me" weekly count in exit-gate telemetry (#299, §13.2, feeds #204).
 * The `feedback_outcome='glad'` rating (from the #258 inform feed) IS captured on
 * the notifications row; this surfaces the trailing-7-day count as the DIRECT
 * "≥1 useful surfacing/week" signal (not the fired-count proxy).
 *
 * Acceptance criteria proven here against the real DB + HTTP surface:
 *  1. `exitGate.gladRatedLast7d` counts `glad`-rated rows with `feedback_at` inside
 *     the trailing 7 days — a `glad` rated 8 days ago is EXCLUDED.
 *  2. `not-useful` / `engaged` ratings do NOT increment it.
 *  3. The "glad rating not captured" caveat is gone.
 *
 * The window boundary is derived from the injected `now` in `getStats` (§2.6); the
 * seeded ratings sit a full day either side of the 7-day edge, so no wall-clock
 * flake is possible (M10). DB-gated; skips when Postgres is unreachable.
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

interface ExitGate {
  gladRatedLast7d: number;
  insightsSurfacedLast7d: number;
  caveats: string[];
}

describe.skipIf(!dbReachable)('exit-gate "glad it told me" weekly count (#299)', () => {
  let app: import('express').Express;
  let sql: (typeof import('../src/db/client.js'))['sql'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function superadmin(): Promise<{ id: string; token: string }> {
    const email = `sa-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'SA' });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = 'superadmin' WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    return { id, token: login.body.data.tokens.accessToken };
  }

  /** Seed a delivered, rated notification whose rating happened `daysAgo` days ago. */
  async function seedRated(
    userId: string,
    outcome: 'glad' | 'not-useful' | 'engaged',
    daysAgo: number,
  ): Promise<void> {
    await sql`
      INSERT INTO notifications
        (user_id, trigger, title, body, deliver_at, delivered_at, feedback_outcome, feedback_at, triage_class)
      VALUES (
        ${userId}, 'insight', 'T', 'B', now(), now(),
        ${outcome},
        now() - (${daysAgo} || ' days')::interval,
        'DIGEST'
      )`;
  }

  it('counts only glad ratings inside the trailing 7 days', async () => {
    const { id, token } = await superadmin();

    await seedRated(id, 'glad', 2); // inside window → counts
    await seedRated(id, 'glad', 8); // 8 days ago → EXCLUDED
    await seedRated(id, 'not-useful', 1); // wrong outcome → excluded
    await seedRated(id, 'engaged', 1); // wrong outcome → excluded

    const res = await request(app).get('/api/admin/stats').set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const gate = res.body.data.exitGate as ExitGate;

    // AC1 + AC2: only the single in-window glad rating counts.
    expect(gate.gladRatedLast7d).toBe(1);

    // AC3: the "glad rating not captured" caveat is gone.
    expect(gate.caveats.some((c) => /glad it told me|not captured/i.test(c))).toBe(false);
  });
});
