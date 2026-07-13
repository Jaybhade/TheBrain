import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DigestJob } from '../src/modules/notifications/digest-queue.js';

/**
 * Persist the triage CLASS on the notifications row (#297). The class already
 * flowed through the delivery gate as an INPUT (#116 quiet hours, #117 bucket)
 * but was dropped at write time; now `claim()` writes it so every delivery
 * outcome is attributable per class (what the #204 exit-gate metrics need).
 *
 * Acceptance criteria proven here:
 *  1. A notification delivered with class TIMELY persists `triage_class = 'TIMELY'`
 *     on its row (and INTERRUPT persists 'INTERRUPT').
 *  2. A notification diverted to digest (empty token bucket) persists its class
 *     on the claimed row, not NULL.
 *
 * Hermetic like the sibling delivery suites: token bucket + digest sink + clock
 * are INJECTED (no real pg-boss/network). DB-gated so `pnpm test` stays green
 * when Postgres is down.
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

describe.skipIf(!dbReachable)('Delivery — persist triage class on the row (#297)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let deliverNotification: (typeof import('../src/modules/notifications/delivery.js'))['deliverNotification'];
  let deliveryKey: (typeof import('../src/modules/notifications/delivery-key.js'))['deliveryKey'];
  let getPushSender: (typeof import('../src/modules/notifications/push/index.js'))['getPushSender'];
  let notificationsRepository: (typeof import('../src/modules/notifications/notifications.repository.js'))['notificationsRepository'];

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const deliveryMod = await import('../src/modules/notifications/delivery.js');
    const keyMod = await import('../src/modules/notifications/delivery-key.js');
    const pushMod = await import('../src/modules/notifications/push/index.js');
    const repoMod = await import('../src/modules/notifications/notifications.repository.js');
    sql = clientMod.sql;
    deliverNotification = deliveryMod.deliverNotification;
    deliveryKey = keyMod.deliveryKey;
    getPushSender = pushMod.getPushSender;
    notificationsRepository = repoMod.notificationsRepository;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    const sender = getPushSender();
    if ('sent' in sender) (sender as { sent: unknown[] }).sent.length = 0;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** A user (tz UTC so quiet hours never interfere) and one registered device. */
  async function userWithDevice(): Promise<{ userId: string; token: string }> {
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, display_name, password_hash, tz)
      VALUES (${`u-${randomUUID()}@test.thebrain.local`}, 'Test User', 'x', 'UTC')
      RETURNING id
    `;
    const userId = user!.id;
    const token = `ExponentPushToken[${randomUUID()}]`;
    await notificationsRepository.registerToken(userId, token, 'ios');
    return { userId, token };
  }

  async function triageClassFor(key: string): Promise<string | null> {
    const rows = await sql<{ triage_class: string | null }[]>`
      SELECT triage_class FROM notifications WHERE delivery_key = ${key}`;
    expect(rows).toHaveLength(1);
    return rows[0]!.triage_class;
  }

  // A fixed noon clock so quiet hours (22:00–08:00) never hold anything, and a
  // bucket that always yields a token so TIMELY takes the deliver path.
  const now = new Date('2026-07-01T12:00:00Z');
  const deliverDeps = {
    now,
    tryConsumeToken: () => true,
    enqueueDigest: () => {},
    armDigestFlush: () => {},
  };

  it('persists triage_class = TIMELY for a delivered TIMELY notification', async () => {
    const { userId } = await userWithDevice();
    const key = deliveryKey('mem-timely', 0);

    const r = await deliverNotification(
      {
        userId,
        deliveryKey: key,
        trigger: 'time',
        notificationClass: 'TIMELY',
        title: 'Reminder',
        body: 'timely ping',
        memoryId: null,
        deliverAt: now,
      },
      deliverDeps,
    );

    expect(r.delivered).toBe(true);
    expect(await triageClassFor(key)).toBe('TIMELY');
  });

  it('persists triage_class = INTERRUPT for a delivered INTERRUPT notification', async () => {
    const { userId } = await userWithDevice();
    const key = deliveryKey('mem-interrupt', 0);

    const r = await deliverNotification(
      {
        userId,
        deliveryKey: key,
        trigger: 'time',
        notificationClass: 'INTERRUPT',
        title: 'Urgent',
        body: 'now',
        memoryId: null,
        deliverAt: now,
      },
      deliverDeps,
    );

    expect(r.delivered).toBe(true);
    expect(await triageClassFor(key)).toBe('INTERRUPT');
  });

  it('persists the class (not NULL) on a notification diverted to digest', async () => {
    const { userId } = await userWithDevice();
    const key = deliveryKey('mem-diverted', 0);
    const digested: DigestJob[] = [];

    const r = await deliverNotification(
      {
        userId,
        deliveryKey: key,
        trigger: 'time',
        notificationClass: 'TIMELY',
        title: 'Reminder',
        body: 'diverted ping',
        memoryId: null,
        deliverAt: now,
      },
      {
        now,
        // Empty bucket → the push is DIVERTED to the digest sink: the row is
        // still CLAIMED (recorded) but not pushed.
        tryConsumeToken: () => false,
        enqueueDigest: (job: DigestJob) => digested.push(job),
        armDigestFlush: () => {},
      },
    );

    expect(r.digested).toBe(true);
    expect(r.delivered).toBe(false);
    expect(digested).toHaveLength(1);
    // The claimed-but-not-pushed row carries its class, not NULL.
    expect(await triageClassFor(key)).toBe('TIMELY');
  });
});
