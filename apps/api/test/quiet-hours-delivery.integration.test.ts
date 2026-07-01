import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Quiet-hours / circadian hold in the delivery pipeline (#116, ADR-0004).
 *
 * Acceptance criteria:
 *  - A TIMELY/DIGEST item in quiet hours is HELD (0 pushes) and re-deferred to
 *    the window end; INTERRUPT is exempt (delivers immediately even at 23:00).
 *  - On release (re-run at/after window end) it delivers EXACTLY ONCE — the
 *    idempotent delivery key (#114) holds across the hold→release.
 *  - "~0% pushes land in quiet hours" is what the held-path test demonstrates.
 *
 * Hermetic: the clock is INJECTED (`now`) and the user's tz is seeded, so the
 * quiet-hours decision is deterministic. The fake push sender records sends
 * without a device/network. Gated on a reachable Postgres like the other
 * integration suites, so `pnpm test` stays green when the DB is down.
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

describe.skipIf(!dbReachable)('Delivery — quiet-hours hold + release (#116)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let deliverNotification: typeof import('../src/modules/notifications/delivery.js')['deliverNotification'];
  let deliveryKey: typeof import('../src/modules/notifications/delivery-key.js')['deliveryKey'];
  let getPushSender: typeof import('../src/modules/notifications/push/index.js')['getPushSender'];
  let notificationsRepository: typeof import('../src/modules/notifications/notifications.repository.js')['notificationsRepository'];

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

  /** A user (with a seeded tz) and one registered device token. */
  async function userWithDevice(tz: string): Promise<{ userId: string; token: string }> {
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, display_name, password_hash, tz)
      VALUES (${`u-${randomUUID()}@test.thebrain.local`}, 'Test User', 'x', ${tz})
      RETURNING id
    `;
    const userId = user!.id;
    const token = `ExponentPushToken[${randomUUID()}]`;
    await notificationsRepository.registerToken(userId, token, 'ios');
    return { userId, token };
  }

  it('HOLDS a TIMELY item at 23:00 local (0 pushes) and re-defers, then delivers exactly once on release', async () => {
    const { userId, token } = await userWithDevice('UTC');
    const sender = getPushSender();
    const key = deliveryKey('mem-quiet', 0);
    const scheduled: { releaseAt: Date }[] = [];

    const base = {
      userId,
      deliveryKey: key,
      trigger: 'time' as const,
      notificationClass: 'TIMELY' as const,
      title: 'Reminder',
      body: 'call Sam',
      memoryId: null,
      deliverAt: new Date('2026-07-01T23:00:00Z'),
    };

    // 23:00 UTC local → inside the 22:00–08:00 quiet window → HELD.
    const held = await deliverNotification(base, {
      now: new Date('2026-07-01T23:00:00Z'),
      scheduleHeldRelease: (_input, releaseAt) => scheduled.push({ releaseAt }),
    });

    expect(held.held).toBe(true);
    expect(held.delivered).toBe(false);
    // AC "~0% pushes in quiet hours": the fake sender recorded ZERO sends.
    expect('sentTo' in sender ? sender.sentTo(token) : []).toHaveLength(0);
    // No notification row was claimed (the key stays free for the release).
    const heldRows = await sql<{ id: string }[]>`SELECT id FROM notifications WHERE delivery_key = ${key}`;
    expect(heldRows).toHaveLength(0);
    // Re-deferred to the next 08:00 local (UTC) = 2026-07-02T08:00Z.
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.releaseAt.toISOString()).toBe('2026-07-02T08:00:00.000Z');

    // RELEASE: re-run at the window end (08:00 local, not quiet) → delivers once.
    const released = await deliverNotification(base, { now: new Date('2026-07-02T08:00:00Z') });
    expect(released.delivered).toBe(true);
    expect(released.held).toBe(false);
    expect('sentTo' in sender ? sender.sentTo(token) : []).toHaveLength(1);

    // Idempotent key holds: a duplicate release fire sends nothing more.
    const dup = await deliverNotification(base, { now: new Date('2026-07-02T08:05:00Z') });
    expect(dup.delivered).toBe(false);
    expect('sentTo' in sender ? sender.sentTo(token) : []).toHaveLength(1);
  });

  it('is EXEMPT for INTERRUPT: delivers immediately even at 23:00 local (quiet)', async () => {
    const { userId, token } = await userWithDevice('UTC');
    const sender = getPushSender();

    const result = await deliverNotification(
      {
        userId,
        deliveryKey: deliveryKey('mem-interrupt', 0),
        trigger: 'time',
        notificationClass: 'INTERRUPT',
        title: 'Reminder',
        body: 'urgent',
        memoryId: null,
        deliverAt: new Date('2026-07-01T23:00:00Z'),
      },
      { now: new Date('2026-07-01T23:00:00Z') },
    );

    expect(result.held).toBe(false);
    expect(result.delivered).toBe(true);
    expect('sentTo' in sender ? sender.sentTo(token) : []).toHaveLength(1);
  });

  it('does NOT hold a TIMELY item at 12:00 local (delivers immediately)', async () => {
    const { userId, token } = await userWithDevice('UTC');
    const sender = getPushSender();

    const result = await deliverNotification(
      {
        userId,
        deliveryKey: deliveryKey('mem-noon', 0),
        trigger: 'time',
        notificationClass: 'TIMELY',
        title: 'Reminder',
        body: 'lunch',
        memoryId: null,
        deliverAt: new Date('2026-07-01T12:00:00Z'),
      },
      { now: new Date('2026-07-01T12:00:00Z') },
    );

    expect(result.held).toBe(false);
    expect(result.delivered).toBe(true);
    expect('sentTo' in sender ? sender.sentTo(token) : []).toHaveLength(1);
  });

  it('reads the user tz from the DB (Asia/Kolkata): 04:00 UTC = 09:30 local is NOT quiet', async () => {
    // Kolkata is UTC+5:30. 04:00 UTC = 09:30 local → past 08:00 → delivers.
    const { userId, token } = await userWithDevice('Asia/Kolkata');
    const sender = getPushSender();

    const result = await deliverNotification(
      {
        userId,
        deliveryKey: deliveryKey('mem-kol', 0),
        trigger: 'time',
        notificationClass: 'DIGEST',
        title: 'Reminder',
        body: 'kolkata',
        memoryId: null,
        deliverAt: new Date('2026-07-01T04:00:00Z'),
      },
      { now: new Date('2026-07-01T04:00:00Z') },
    );

    expect(result.delivered).toBe(true);
    expect('sentTo' in sender ? sender.sentTo(token) : []).toHaveLength(1);
  });
});
