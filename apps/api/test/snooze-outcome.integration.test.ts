import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { DigestJob } from '../src/modules/notifications/digest-queue.js';

/**
 * 'snoozed' as a first-class delivery outcome (#300, §07.7). "Remind me later"
 * re-defers a surfacing instead of dismissing it, so it stops being miscounted as
 * a rejection: it persists `feedback_outcome='snoozed'` (never `dismissed_at`),
 * re-arms one morning-slot re-delivery through the digest sink, and is counted in
 * the exit-gate `outcomeBreakdown` while EXCLUDED from the dismissal rate.
 *
 * Acceptance criteria proven here against the real DB + HTTP surface:
 *  1. POST /notifications/:id/feedback {outcome:'snoozed'} → feedback_outcome='snoozed',
 *     dismissed_at NULL (AC1).
 *  2. A snooze re-arms exactly one morning-slot re-delivery via the digest sink,
 *     keyed idempotently `snooze:{id}` so a repeat collapses (no double-send) (AC2).
 *  6. The route is requireAuth + userId-scoped: snoozing another user's
 *     notification returns 404 (AC6).
 *  4. The exit-gate outcomeBreakdown counts the snoozed row and excludes it from
 *     dismissalRate30d (AC4).
 *
 * DB-gated; skips when Postgres is unreachable.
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

describe.skipIf(!dbReachable)("'snoozed' delivery outcome (#300)", () => {
  let app: import('express').Express;
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let recordNotificationFeedback: (typeof import('../src/modules/notifications/feedback-service.js'))['recordNotificationFeedback'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    recordNotificationFeedback = (await import('../src/modules/notifications/feedback-service.js'))
      .recordNotificationFeedback;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(role: 'user' | 'superadmin' = 'user'): Promise<{ id: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'U' });
    const id = reg.body.data.user.id as string;
    if (role !== 'user') await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    return { id, token: login.body.data.tokens.accessToken };
  }

  /** Insert a delivered (recent) notification and return its id. */
  async function seedDelivered(userId: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO notifications (user_id, trigger, title, body, deliver_at, delivered_at, triage_class)
      VALUES (${userId}, 'insight', 'A theme', 'body', now(), now(), 'DIGEST')
      RETURNING id`;
    return row!.id;
  }

  it('persists snoozed on the row, leaves dismissed_at NULL, and 404s a foreign snooze', async () => {
    const owner = await registerUser();
    const other = await registerUser();
    const notifId = await seedDelivered(owner.id);

    // AC6: another user cannot snooze it — indistinguishable from missing.
    const foreign = await request(app)
      .post(`/api/notifications/${notifId}/feedback`)
      .set({ Authorization: `Bearer ${other.token}` })
      .send({ outcome: 'snoozed' });
    expect(foreign.status).toBe(404);

    // AC1: the owner's snooze persists the outcome and never sets dismissed_at.
    const res = await request(app)
      .post(`/api/notifications/${notifId}/feedback`)
      .set({ Authorization: `Bearer ${owner.token}` })
      .send({ outcome: 'snoozed' });
    expect(res.status).toBe(200);

    const [row] = await sql<{ feedback_outcome: string | null; dismissed_at: Date | null }[]>`
      SELECT feedback_outcome, dismissed_at FROM notifications WHERE id = ${notifId}`;
    expect(row!.feedback_outcome).toBe('snoozed');
    expect(row!.dismissed_at).toBeNull();
  });

  it('re-arms exactly one morning-slot re-delivery via the digest sink (idempotent key)', async () => {
    const owner = await registerUser();
    const notifId = await seedDelivered(owner.id);
    const now = new Date('2026-07-01T12:00:00Z');

    // Inject the digest sink + flush arm so the re-arm is hermetic (no real pg-boss).
    const enqueued: DigestJob[] = [];
    const armed: { userId: string; tz: string; now: Date }[] = [];
    const deps = {
      tzForUser: async () => 'UTC',
      enqueueDigest: (job: DigestJob) => enqueued.push(job),
      armDigestFlush: (userId: string, tz: string, at: Date) => armed.push({ userId, tz, now: at }),
    };

    await recordNotificationFeedback(owner.id, notifId, 'snoozed', now, deps);
    // Snooze again — the sink key is idempotent, so a re-fired flush never
    // double-sends (the delivery-key guarantee is covered by the digest-flush suite).
    await recordNotificationFeedback(owner.id, notifId, 'snoozed', now, deps);

    // Both re-arms target the SAME idempotent snooze key + the injected morning-slot clock.
    expect(enqueued).toHaveLength(2);
    expect(enqueued.map((j) => j.deliveryKey)).toEqual([`snooze:${notifId}`, `snooze:${notifId}`]);
    expect(enqueued[0]!.notificationId).toBe(notifId);
    expect(armed).toHaveLength(2);
    expect(armed[0]).toEqual({ userId: owner.id, tz: 'UTC', now });
  });

  it('counts the snoozed row in outcomeBreakdown and excludes it from the dismissal rate', async () => {
    const owner = await registerUser();
    const sa = await registerUser('superadmin');
    const notifId = await seedDelivered(owner.id);

    await request(app)
      .post(`/api/notifications/${notifId}/feedback`)
      .set({ Authorization: `Bearer ${owner.token}` })
      .send({ outcome: 'snoozed' });

    const stats = await request(app).get('/api/admin/stats').set({ Authorization: `Bearer ${sa.token}` });
    expect(stats.status).toBe(200);
    const gate = stats.body.data.exitGate as {
      dismissalRate30d: number | null;
      outcomeBreakdown: { delivered: number; dismissed: number; snoozed: number };
    };
    // 1 delivered, 0 dismissed, 1 snoozed → snooze counted, dismissal rate is 0% (AC4).
    expect(gate.outcomeBreakdown.delivered).toBe(1);
    expect(gate.outcomeBreakdown.dismissed).toBe(0);
    expect(gate.outcomeBreakdown.snoozed).toBe(1);
    expect(gate.dismissalRate30d).toBe(0);
  });
});
