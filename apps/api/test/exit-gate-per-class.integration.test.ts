import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Per-class + outcome-typed exit-gate dismissal breakdown (#298, §13.2, feeds #204).
 * Now that `triageClass` is persisted (#297), `GET /admin/stats` splits the
 * dismissal rate per triage class and splits delivered notifications by outcome
 * type — so a single noisy class is diagnosable before users mute the whole
 * proactive layer.
 *
 * Acceptance criteria proven here against the real DB + HTTP surface:
 *  1. `exitGate.dismissalByClass` reports a rate for each of INTERRUPT/TIMELY/DIGEST
 *     from mixed-class seeded delivered+dismissed rows.
 *  2. Overall `dismissalRate30d` still equals dismissed/delivered across all rows.
 *  3. `outcomeBreakdown` reports a `snoozed` bucket (0) distinct from `dismissed`.
 *  4. The stale "per-class breakdown is not recorded" caveat is gone.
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

interface ExitGate {
  dismissalRate30d: number | null;
  dismissalByClass: Record<string, number | null>;
  outcomeBreakdown: {
    delivered: number;
    dismissed: number;
    engaged: number;
    glad: number;
    notUseful: number;
    snoozed: number;
  };
  caveats: string[];
}

describe.skipIf(!dbReachable)('exit-gate per-class dismissal breakdown (#298)', () => {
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

  /** Insert one delivered notification row (recent, so inside the 30-day window). */
  async function seedDelivered(
    userId: string,
    triageClass: string,
    opts: { dismissed?: boolean; feedback?: 'engaged' | 'glad' | 'not-useful' } = {},
  ): Promise<void> {
    await sql`
      INSERT INTO notifications
        (user_id, trigger, title, body, deliver_at, delivered_at, dismissed_at, feedback_outcome, triage_class)
      VALUES (
        ${userId}, 'time', 'T', 'B', now(), now(),
        ${opts.dismissed ? sql`now()` : null},
        ${opts.feedback ?? null},
        ${triageClass}
      )`;
  }

  it('splits dismissal per class, keeps the overall rate, and exposes a snoozed bucket', async () => {
    const { id, token } = await superadmin();

    // INTERRUPT: 4 delivered, 1 dismissed → 25%
    await seedDelivered(id, 'INTERRUPT', { dismissed: true, feedback: 'not-useful' });
    await seedDelivered(id, 'INTERRUPT');
    await seedDelivered(id, 'INTERRUPT', { feedback: 'engaged' });
    await seedDelivered(id, 'INTERRUPT');
    // TIMELY: 2 delivered, 0 dismissed → 0%
    await seedDelivered(id, 'TIMELY', { feedback: 'glad' });
    await seedDelivered(id, 'TIMELY');
    // DIGEST: 2 delivered, 2 dismissed → 100%
    await seedDelivered(id, 'DIGEST', { dismissed: true });
    await seedDelivered(id, 'DIGEST', { dismissed: true });
    // Overall: 8 delivered, 3 dismissed → 37.5%

    const res = await request(app).get('/api/admin/stats').set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const gate = res.body.data.exitGate as ExitGate;

    // AC1 — per-class rates.
    expect(gate.dismissalByClass.INTERRUPT).toBe(25);
    expect(gate.dismissalByClass.TIMELY).toBe(0);
    expect(gate.dismissalByClass.DIGEST).toBe(100);

    // AC2 — overall dismissed/delivered across all classes.
    expect(gate.dismissalRate30d).toBe(37.5);

    // AC3 — outcome breakdown: snoozed bucket at 0, distinct from dismissed.
    expect(gate.outcomeBreakdown.delivered).toBe(8);
    expect(gate.outcomeBreakdown.dismissed).toBe(3);
    expect(gate.outcomeBreakdown.snoozed).toBe(0);
    expect(gate.outcomeBreakdown.engaged).toBe(1);
    expect(gate.outcomeBreakdown.glad).toBe(1);
    // The dismissed swipe on the INTERRUPT row that is ALSO rated 'not-useful'
    // counts in BOTH signals — independent, not de-duped into the rate (see PR).
    expect(gate.outcomeBreakdown.notUseful).toBe(1);

    // AC4 — the stale "per-class breakdown is not recorded" caveat is gone.
    expect(gate.caveats.some((c) => /per-class|breakdown are not recorded/i.test(c))).toBe(false);
  });
});
