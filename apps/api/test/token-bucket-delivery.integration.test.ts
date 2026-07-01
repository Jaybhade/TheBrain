import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DigestJob } from '../src/modules/notifications/digest-queue.js';

/**
 * Token-bucket backpressure in the delivery pipeline (#117, ADR-0004) — the
 * load-bearing anti-spam P0.
 *
 * Acceptance criteria:
 *  1. A burst beyond capacity diverts overflow to the digest sink: the first 6
 *     non-INTERRUPT pushes deliver (fake sender records 6 sends), the overflow
 *     returns `digested:true`, lands in the (fake) digest sink, and is NOT
 *     pushed. An INTERRUPT in the middle BYPASSES the bucket and pushes.
 *  2. Refill + overflow behaviour is asserted hermetically with a FIXED clock —
 *     covered at the unit level by `token-bucket.unit.test.ts`; here the bucket
 *     is injected (fixed `now`) so the DELIVERY divert is deterministic.
 *
 * Hermetic: the token bucket + digest enqueue + clock are INJECTED, so no real
 * pg-boss/network. The fake push sender records sends. Gated on a reachable
 * Postgres like the other integration suites (the claim + row assertions need
 * the DB), so `pnpm test` stays green when the DB is down.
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

describe.skipIf(!dbReachable)('Delivery — token-bucket backpressure + digest divert (#117)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let deliverNotification: typeof import('../src/modules/notifications/delivery.js')['deliverNotification'];
  let deliveryKey: typeof import('../src/modules/notifications/delivery-key.js')['deliveryKey'];
  let getPushSender: typeof import('../src/modules/notifications/push/index.js')['getPushSender'];
  let notificationsRepository: typeof import('../src/modules/notifications/notifications.repository.js')['notificationsRepository'];
  let TokenBucket: typeof import('../src/modules/notifications/token-bucket.js')['TokenBucket'];
  let BUCKET_CAPACITY: number;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const deliveryMod = await import('../src/modules/notifications/delivery.js');
    const keyMod = await import('../src/modules/notifications/delivery-key.js');
    const pushMod = await import('../src/modules/notifications/push/index.js');
    const repoMod = await import('../src/modules/notifications/notifications.repository.js');
    const bucketMod = await import('../src/modules/notifications/token-bucket.js');
    sql = clientMod.sql;
    deliverNotification = deliveryMod.deliverNotification;
    deliveryKey = keyMod.deliveryKey;
    getPushSender = pushMod.getPushSender;
    notificationsRepository = repoMod.notificationsRepository;
    TokenBucket = bucketMod.TokenBucket;
    BUCKET_CAPACITY = bucketMod.BUCKET_CAPACITY;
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

  it('delivers the first 6 (capacity), diverts overflow to digest (not pushed); INTERRUPT bypasses', async () => {
    const { userId, token } = await userWithDevice();
    const sender = getPushSender();

    // Injected, isolated bucket + fake digest sink; a fixed noon clock so quiet
    // hours (22:00–08:00) never hold anything — this isolates the bucket gate.
    const bucket = new TokenBucket();
    const digested: DigestJob[] = [];
    const now = new Date('2026-07-01T12:00:00Z');
    const deps = {
      now,
      tryConsumeToken: (id: string, at: Date) => bucket.tryConsume(id, at),
      enqueueDigest: (job: DigestJob) => digested.push(job),
      // #118: a divert also arms a morning flush — no-op here to keep the bucket
      // test hermetic (the flush drain is covered by digest-flush tests).
      armDigestFlush: () => {},
    };

    const timely = (i: number) =>
      deliverNotification(
        {
          userId,
          deliveryKey: deliveryKey(`mem-${i}`, 0),
          trigger: 'time' as const,
          notificationClass: 'TIMELY' as const,
          title: 'Reminder',
          body: `ping ${i}`,
          memoryId: null,
          deliverAt: now,
        },
        deps,
      );

    // First 6 (= capacity) spend a token each → delivered + pushed.
    for (let i = 0; i < BUCKET_CAPACITY; i += 1) {
      const r = await timely(i);
      expect(r.delivered).toBe(true);
      expect(r.digested).toBe(false);
    }
    expect(sender.sentTo(token)).toHaveLength(BUCKET_CAPACITY);
    expect(digested).toHaveLength(0);

    // 7th + 8th: bucket empty → DIVERTED to digest, NOT pushed.
    const over1 = await timely(6);
    const over2 = await timely(7);
    for (const r of [over1, over2]) {
      expect(r.digested).toBe(true);
      expect(r.delivered).toBe(false);
      expect(r.held).toBe(false);
    }
    // Still only 6 pushes; the two overflow items landed in the digest sink.
    expect(sender.sentTo(token)).toHaveLength(BUCKET_CAPACITY);
    expect(digested).toHaveLength(2);
    expect(digested.map((j) => j.deliveryKey)).toEqual([
      deliveryKey('mem-6', 0),
      deliveryKey('mem-7', 0),
    ]);
    // The diverted rows were CLAIMED (recorded) but never marked delivered, so
    // #118 can find them: deliveredAt is null.
    for (const key of [deliveryKey('mem-6', 0), deliveryKey('mem-7', 0)]) {
      const rows = await sql<{ delivered_at: Date | null }[]>`
        SELECT delivered_at FROM notifications WHERE delivery_key = ${key}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.delivered_at).toBeNull();
    }

    // INTERRUPT mid-overflow: EXEMPT from the bucket → delivers + pushes even
    // though the bucket is empty, and never touches the digest sink.
    const interrupt = await deliverNotification(
      {
        userId,
        deliveryKey: deliveryKey('mem-interrupt', 0),
        trigger: 'time',
        notificationClass: 'INTERRUPT',
        title: 'Urgent',
        body: 'now',
        memoryId: null,
        deliverAt: now,
      },
      deps,
    );
    expect(interrupt.delivered).toBe(true);
    expect(interrupt.digested).toBe(false);
    expect(sender.sentTo(token)).toHaveLength(BUCKET_CAPACITY + 1);
    expect(digested).toHaveLength(2); // unchanged — INTERRUPT never diverts
  });

  it('a duplicate overflow (same key re-fire) does not double-enqueue to digest', async () => {
    const { userId } = await userWithDevice();

    const digested: DigestJob[] = [];
    const now = new Date('2026-07-01T12:00:00Z');
    const deps = {
      now,
      // Force an empty bucket so every call is overflow.
      tryConsumeToken: () => false,
      enqueueDigest: (job: DigestJob) => digested.push(job),
      armDigestFlush: () => {},
    };

    const input = {
      userId,
      deliveryKey: deliveryKey('mem-dup', 0),
      trigger: 'time' as const,
      notificationClass: 'TIMELY' as const,
      title: 'Reminder',
      body: 'dup',
      memoryId: null,
      deliverAt: now,
    };

    const first = await deliverNotification(input, deps);
    expect(first.digested).toBe(true);
    // Re-fire the SAME key: the claim conflicts → no-op, no second enqueue.
    const second = await deliverNotification(input, deps);
    expect(second.digested).toBe(false);
    expect(second.delivered).toBe(false);
    expect(digested).toHaveLength(1);
  });
});
