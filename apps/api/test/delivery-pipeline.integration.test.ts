import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Unified delivery pipeline + idempotent delivery key (#114, ADR-0004).
 *
 * Acceptance criteria:
 *  1. Every push flows through the pipeline with an idempotent key; a duplicate
 *     key is a no-op (asserted: a second `deliverNotification` with the SAME key
 *     inserts no second row and records no second send).
 *  2. Hermetic test via the fake push sender asserts single delivery under retry
 *     (asserted: invoke the pipeline TWICE with the same key — simulating a
 *     pg-boss retry / multi-fire — and the FakePushSender records exactly ONE
 *     send).
 *
 * Gated on a reachable Postgres exactly like api.integration.test.ts: when the
 * DB is unreachable the suite skips so `pnpm test` stays green. The Vitest
 * globalSetup has created the `*_test` DB and applied migrations (incl. 0007's
 * delivery_key column + unique index, which makes the dedup race-safe).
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

describe.skipIf(!dbReachable)('Delivery pipeline — idempotent delivery key (#114)', () => {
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
    // Reset the process-wide fake sender's in-process log between tests.
    const sender = getPushSender();
    if ('sent' in sender) (sender as { sent: unknown[] }).sent.length = 0;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** A user with one registered device token. Returns the userId + token. */
  async function userWithDevice(): Promise<{ userId: string; token: string }> {
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, display_name, password_hash)
      VALUES (${`u-${randomUUID()}@test.thebrain.local`}, 'Test User', 'x')
      RETURNING id
    `;
    const userId = user!.id;
    const token = `ExponentPushToken[${randomUUID()}]`;
    await notificationsRepository.registerToken(userId, token, 'ios');
    return { userId, token };
  }

  it('delivers once and records a fake-sender send on the first (owning) call', async () => {
    const { userId, token } = await userWithDevice();
    const sender = getPushSender();

    const result = await deliverNotification({
      userId,
      deliveryKey: deliveryKey('mem-1', 0),
      trigger: 'time',
      // INTERRUPT is quiet-hours-exempt, so this #114 pipeline test is
      // deterministic regardless of wall-clock time.
      notificationClass: 'INTERRUPT',
      title: 'Reminder',
      body: 'call Sam',
      memoryId: null,
      deliverAt: new Date(),
    });

    expect(result.delivered).toBe(true);
    expect(result.notificationId).toBeTruthy();
    // Exactly one row, delivered.
    const rows = await sql<{ id: string; delivered_at: string | null }[]>`
      SELECT id, delivered_at FROM notifications WHERE delivery_key = ${deliveryKey('mem-1', 0)}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.delivered_at).toBeTruthy();
    // The fake sender recorded exactly one send to the device.
    const sent = 'sentTo' in sender ? sender.sentTo(token) : [];
    expect(sent).toHaveLength(1);
  });

  it('is a no-op under retry: a duplicate key sends nothing and inserts no second row', async () => {
    const { userId, token } = await userWithDevice();
    const sender = getPushSender();
    const key = deliveryKey('mem-retry', 0);

    const input = {
      userId,
      deliveryKey: key,
      trigger: 'time' as const,
      notificationClass: 'INTERRUPT' as const,
      title: 'Reminder',
      body: 'submit report',
      memoryId: null,
      deliverAt: new Date(),
    };

    // Fire #1 (owns the key) then fire #2 (a pg-boss retry / multi-fire).
    const first = await deliverNotification(input);
    const second = await deliverNotification(input);

    expect(first.delivered).toBe(true);
    expect(second.delivered).toBe(false); // duplicate key → no-op
    expect(second.notificationId).toBeNull();

    // ACCEPTANCE: exactly ONE send recorded by the fake sender under retry.
    const sent = 'sentTo' in sender ? sender.sentTo(token) : [];
    expect(sent).toHaveLength(1);

    // ACCEPTANCE: the duplicate key did not create a second row.
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM notifications WHERE delivery_key = ${key}
    `;
    expect(rows).toHaveLength(1);
  });

  it('different lead indexes for the same object are distinct deliveries (not deduped)', async () => {
    const { userId, token } = await userWithDevice();
    const sender = getPushSender();

    const base = {
      userId,
      trigger: 'time' as const,
      notificationClass: 'INTERRUPT' as const,
      title: 'Reminder',
      body: 'leadtest',
      memoryId: null,
      deliverAt: new Date(),
    };
    const lead0 = await deliverNotification({ ...base, deliveryKey: deliveryKey('mem-leads', 0) });
    const lead1 = await deliverNotification({ ...base, deliveryKey: deliveryKey('mem-leads', 1) });

    expect(lead0.delivered).toBe(true);
    expect(lead1.delivered).toBe(true);
    const sent = 'sentTo' in sender ? sender.sentTo(token) : [];
    expect(sent).toHaveLength(2);
  });
});
