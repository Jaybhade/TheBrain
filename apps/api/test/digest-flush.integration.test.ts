import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DigestJob } from '../src/modules/notifications/digest-queue.js';

/**
 * Digest coalescing into one morning-slot ping (#118, ADR-0004) — the drain +
 * coalesce + 08:30-local delivery that DRAINS the #117 overflow sink.
 *
 * Acceptance criteria:
 *  1. Multiple digest items collapse into ONE ping at the morning slot: a burst
 *     of N diverted items for one user, drained through the real pg-boss
 *     `DIGEST_QUEUE` + coalescer, yields exactly ONE fake-sender send carrying a
 *     summary of all N.
 *  2. ≥70% collapse: N=10 → 1 ping ⇒ 90% collapsed (asserted).
 *  3. Idempotent: a second flush for the same user+morning sends nothing more.
 *
 * The coalesced ping is sent DIRECTLY (via `flushUserDigest`), NOT re-routed
 * through `deliverNotification` — so it is never re-bucketed / re-quiet-housed.
 *
 * Hermetic: the flush `now` is FIXED (fixed clock); the enqueue uses the real
 * durable sink so the drain is exercised end to end. Gated on a reachable
 * Postgres like the other integration suites, so `pnpm test` stays green when
 * the DB is down (the pure unit tests cover the ACs regardless).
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

describe.skipIf(!dbReachable)('Digest — coalescing into one morning-slot ping (#118)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let flushUserDigest: (typeof import('../src/modules/notifications/digest-flush-queue.js'))['flushUserDigest'];
  let getPushSender: (typeof import('../src/modules/notifications/push/index.js'))['getPushSender'];
  let notificationsRepository: (typeof import('../src/modules/notifications/notifications.repository.js'))['notificationsRepository'];
  let getBoss: (typeof import('../src/modules/memory/encode-queue.js'))['getBoss'];
  let DIGEST_QUEUE: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const flushMod = await import('../src/modules/notifications/digest-flush-queue.js');
    const pushMod = await import('../src/modules/notifications/push/index.js');
    const repoMod = await import('../src/modules/notifications/notifications.repository.js');
    const bossMod = await import('../src/modules/memory/encode-queue.js');
    const sinkMod = await import('../src/modules/notifications/digest-queue.js');
    sql = clientMod.sql;
    flushUserDigest = flushMod.flushUserDigest;
    getPushSender = pushMod.getPushSender;
    notificationsRepository = repoMod.notificationsRepository;
    getBoss = bossMod.getBoss;
    DIGEST_QUEUE = sinkMod.DIGEST_QUEUE;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    const sender = getPushSender();
    if ('sent' in sender) (sender as { sent: unknown[] }).sent.length = 0;
    // Drain any leftover sink jobs from a prior test so this run is isolated.
    const boss = await getBoss();
    await boss.createQueue(DIGEST_QUEUE, { retryLimit: 3, retryBackoff: true });
    let leftover = await boss.fetch<DigestJob>(DIGEST_QUEUE, { batchSize: 1000 });
    while (leftover && leftover.length > 0) {
      await boss.complete(
        DIGEST_QUEUE,
        leftover.map((j) => j.id),
      );
      leftover = await boss.fetch<DigestJob>(DIGEST_QUEUE, { batchSize: 1000 });
    }
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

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

  it('collapses a burst of 10 diverted items into ONE morning ping (≥70% collapse)', async () => {
    const { userId, token } = await userWithDevice();
    const sender = getPushSender();
    const boss = await getBoss();

    // Simulate #117 having diverted a burst of 10: claim each row (deliveredAt
    // null) and enqueue it to the durable sink, exactly as the pipeline does.
    const N = 10;
    for (let i = 0; i < N; i += 1) {
      const deliveryKey = `notify:mem-${i}:0`;
      const claimed = await notificationsRepository.claim({
        userId,
        deliveryKey,
        trigger: 'time',
        title: `Reminder ${i}`,
        body: `body ${i}`,
        memoryId: null,
        deliverAt: new Date('2026-07-01T12:00:00Z'),
      });
      await boss.send(DIGEST_QUEUE, {
        userId,
        deliveryKey,
        notificationId: claimed!.id,
        trigger: 'time',
        title: `Reminder ${i}`,
        body: `body ${i}`,
        memoryId: null,
      } satisfies DigestJob);
    }

    // Fire the flush at the morning slot (fixed clock). Real drain (pg-boss
    // fetch, filtered to this user) + coalesce + claim + push + markDelivered.
    const real = await flushUserDigest(userId, '2026-07-02', {
      now: new Date('2026-07-02T08:30:00Z'),
    });
    expect(real.sent).toBe(true);
    expect(real.count).toBe(N);

    // Exactly ONE coalesced push to the device — N items → 1 ping ⇒ 90% collapse.
    const pushes = sender.sentTo(token);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.message.title).toBe('10 updates from TheBrain');
    for (let i = 0; i < N; i += 1) {
      expect(pushes[0]!.message.body).toContain(`Reminder ${i}`);
    }

    // The idempotent digest row was created and marked delivered…
    const digestRows = await sql<{ delivered_at: Date | null }[]>`
      SELECT delivered_at FROM notifications WHERE delivery_key = ${`digest:${userId}:2026-07-02`}`;
    expect(digestRows).toHaveLength(1);
    expect(digestRows[0]!.delivered_at).not.toBeNull();

    // …and every coalesced item's own row is now delivered (went out in the digest).
    const pending = await sql<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM notifications
      WHERE user_id = ${userId} AND delivered_at IS NULL`;
    expect(pending[0]!.n).toBe(0);
  });

  it('is idempotent — a re-fired flush for the same morning sends nothing more', async () => {
    const { userId, token } = await userWithDevice();
    const sender = getPushSender();
    const boss = await getBoss();

    for (let i = 0; i < 3; i += 1) {
      const deliveryKey = `notify:dup-${i}:0`;
      const claimed = await notificationsRepository.claim({
        userId,
        deliveryKey,
        trigger: 'time',
        title: `Reminder ${i}`,
        body: `body ${i}`,
        memoryId: null,
        deliverAt: new Date('2026-07-01T12:00:00Z'),
      });
      await boss.send(DIGEST_QUEUE, {
        userId,
        deliveryKey,
        notificationId: claimed!.id,
        trigger: 'time',
        title: `Reminder ${i}`,
        body: `body ${i}`,
        memoryId: null,
      } satisfies DigestJob);
    }

    const first = await flushUserDigest(userId, '2026-07-02', {
      now: new Date('2026-07-02T08:30:00Z'),
    });
    expect(first.sent).toBe(true);
    expect(sender.sentTo(token)).toHaveLength(1);

    // Re-fire: the sink is now empty AND the digest key is claimed → no send.
    const second = await flushUserDigest(userId, '2026-07-02', {
      now: new Date('2026-07-02T08:30:00Z'),
    });
    expect(second.sent).toBe(false);
    expect(sender.sentTo(token)).toHaveLength(1); // unchanged — no double-send
  });
});
