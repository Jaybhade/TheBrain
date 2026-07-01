import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { computeHeat } from '@thebrain/core';

/**
 * Hermetic DB-gated test for the scheduled heat recompute + re-tier job (#132,
 * ADR-0003 §06.4). Everything runs against an INJECTED fixed `now`, so decay is
 * asserted over simulated time with no real waiting.
 *
 * Coverage vs the acceptance criteria:
 *  - AC1: an untouched object's heat decays and it demotes exactly one band, with
 *    `tier_changed_at` stamped.
 *  - AC2: the candidate SELECT returns only stale rows (≤500); a fresh
 *    (just-recomputed) row is not reselected.
 *  - AC3: a second immediate `runHeatRecompute` with the SAME `now` leaves
 *    heat/tier unchanged — idempotent, no double-decay.
 *  - Owner isolation: a second user's rows use that user's freq norm and are not
 *    touched by the first user's cycle.
 *
 * Same DB gating as the other integration suites: unset/unreachable DATABASE_URL
 * skips so `pnpm test` stays green where no DB is present.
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

describe.skipIf(!dbReachable)('scheduled heat recompute + re-tier (#132, §06.4)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let db: (typeof import('../src/db/client.js'))['db'];
  let memories: (typeof import('../src/db/schema.js'))['memories'];
  let users: (typeof import('../src/db/schema.js'))['users'];
  let runHeatRecompute: (typeof import('../src/modules/memory/heat-recompute-queue.js'))['runHeatRecompute'];
  let selectStaleCandidates: (typeof import('../src/modules/memory/heat-recompute-queue.js'))['selectStaleCandidates'];
  let eq: (typeof import('drizzle-orm'))['eq'];

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const schemaMod = await import('../src/db/schema.js');
    const jobMod = await import('../src/modules/memory/heat-recompute-queue.js');
    const drizzleMod = await import('drizzle-orm');
    sql = clientMod.sql;
    db = clientMod.db;
    memories = schemaMod.memories;
    users = schemaMod.users;
    runHeatRecompute = jobMod.runHeatRecompute;
    selectStaleCandidates = jobMod.selectStaleCandidates;
    eq = drizzleMod.eq;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function seedUser(): Promise<string> {
    const id = randomUUID();
    await db.insert(users).values({
      id,
      email: `user-${id}@test.thebrain.local`,
      displayName: 'Heat User',
      passwordHash: 'x',
    });
    return id;
  }

  /** Insert an active memory row with explicit heat-engine state. */
  async function seedMemory(
    userId: string,
    opts: {
      type?: string;
      tier: string;
      heat: number;
      salience?: number;
      accessCount?: number;
      lastAccessedAt: Date | null;
      heatAt: Date | null;
      createdAt?: Date;
    },
  ): Promise<string> {
    const id = randomUUID();
    const createdAt = opts.createdAt ?? new Date('2026-01-01T00:00:00.000Z');
    await db.insert(memories).values({
      id,
      userId,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: (opts.type ?? 'episodic') as any,
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: 'seed',
      text: 'seed',
      heat: opts.heat,
      tier: opts.tier,
      salience: opts.salience ?? 0.6,
      confidence: 0.7,
      accessCount: opts.accessCount ?? 0,
      entities: [],
      tags: [],
      links: [],
      provenance: { origin: { source: 'text', at: createdAt.toISOString() }, history: [] },
      typeAttrs: {},
      version: 1,
      isPrivate: false,
      createdAt,
      updatedAt: createdAt,
      lastAccessedAt: opts.lastAccessedAt,
      heatAt: opts.heatAt,
    });
    return id;
  }

  async function readRow(id: string) {
    const [row] = await db.select().from(memories).where(eq(memories.id, id));
    return row!;
  }

  it('AC1: an untouched object decays and demotes exactly one band, tier_changed_at stamped', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');

    // An episodic object last accessed ~30 days ago, its `heat`/`tier` stale from
    // long ago (heat_at well past the WARM cadence). Seed it WARM but with signals
    // whose recomputed heat lands in COOL — so the correct result is a one-band
    // demotion WARM → COOL.
    const lastAccessedAt = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const id = await seedMemory(userId, {
      type: 'episodic',
      tier: 'warm',
      heat: 0.45, // stale stored value (WARM band)
      salience: 0.6,
      accessCount: 3,
      lastAccessedAt,
      heatAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000), // way stale
    });

    // Expected heat: pure f(now, row) with THIS user's freq norm. maxAccess=3 →
    // userFreqNorm = log(4). Assert the recompute matches that exact value and it
    // demotes to the neighbouring band.
    const expectedHeat = computeHeat(
      {
        type: 'episodic',
        lastAccessedMsAgo: now.getTime() - lastAccessedAt.getTime(),
        accessCount: 3,
        salience: 0.6,
      },
      Math.log1p(3),
    );

    const summary = await runHeatRecompute({ now });
    expect(summary.recomputedCount).toBe(1);
    expect(summary.reTieredCount).toBe(1);

    const row = await readRow(id);
    expect(row.heat).toBeCloseTo(expectedHeat, 5);
    // Decayed below the stored 0.45.
    expect(row.heat).toBeLessThan(0.45);
    // WARM band is [0.30, 0.60); COOL band is [0.12, 0.30). The decayed heat lands
    // in COOL → exactly one band down.
    expect(row.heat).toBeGreaterThanOrEqual(0.12);
    expect(row.heat).toBeLessThan(0.3);
    expect(row.tier).toBe('cool');
    // tier_changed_at stamped to `now` because the band moved.
    expect(row.tierChangedAt?.toISOString()).toBe(now.toISOString());
    // heat_at advanced to `now`.
    expect(row.heatAt?.toISOString()).toBe(now.toISOString());
    // The per-user freq norm was cached.
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    expect(u!.userFreqNorm).toBeCloseTo(Math.log1p(3), 5);
  });

  it('AC2: candidate SELECT returns only stale rows, batch ≤500, fresh row not reselected', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');

    // A stale row (heat_at 10 days ago; WARM cadence is 24h).
    const staleId = await seedMemory(userId, {
      tier: 'warm',
      heat: 0.4,
      lastAccessedAt: new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000),
    });
    // A FRESH row (just computed 1 minute ago; well within the HOT 6h cadence and
    // not touched since) — must NOT be a candidate.
    const freshId = await seedMemory(userId, {
      tier: 'hot',
      heat: 0.8,
      lastAccessedAt: new Date(now.getTime() - 60 * 1000),
      heatAt: new Date(now.getTime() - 60 * 1000),
    });

    const candidates = await selectStaleCandidates(userId, now);
    const ids = candidates.map((c) => c.id);
    expect(ids).toContain(staleId);
    expect(ids).not.toContain(freshId);
    expect(candidates.length).toBeLessThanOrEqual(500);

    // After a full cycle the stale row is recomputed (heat_at = now); a fresh
    // re-select finds nothing stale for this user.
    await runHeatRecompute({ now });
    const after = await selectStaleCandidates(userId, now);
    expect(after.length).toBe(0);
  });

  it('AC3: a second run with the SAME now is idempotent — no double-decay', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');
    const id = await seedMemory(userId, {
      type: 'episodic',
      tier: 'warm',
      heat: 0.45,
      salience: 0.6,
      accessCount: 3,
      lastAccessedAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
    });

    const first = await runHeatRecompute({ now });
    expect(first.recomputedCount).toBe(1);
    const afterFirst = await readRow(id);

    // Same clock → the row is no longer stale (heat_at === now), so nothing is
    // recomputed and heat/tier are byte-for-byte identical (heat = f(now)).
    const second = await runHeatRecompute({ now });
    expect(second.recomputedCount).toBe(0);
    const afterSecond = await readRow(id);

    expect(afterSecond.heat).toBe(afterFirst.heat);
    expect(afterSecond.tier).toBe(afterFirst.tier);
    expect(afterSecond.tierChangedAt?.toISOString()).toBe(
      afterFirst.tierChangedAt?.toISOString(),
    );
  });

  it('owner isolation: a cycle uses each user\'s own freq norm and never crosses users', async () => {
    const now = new Date('2026-07-01T12:00:00.000Z');
    const userA = await seedUser();
    const userB = await seedUser();

    // User A: a heavily-accessed corpus (max access 100 → large freq norm).
    await seedMemory(userA, {
      tier: 'hot',
      heat: 0.9,
      accessCount: 100,
      lastAccessedAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
    });
    const aId = await seedMemory(userA, {
      tier: 'warm',
      heat: 0.4,
      accessCount: 5,
      lastAccessedAt: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
    });
    // User B: an identical-signal row but a small corpus (max access 5).
    const bId = await seedMemory(userB, {
      tier: 'warm',
      heat: 0.4,
      accessCount: 5,
      lastAccessedAt: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
    });

    await runHeatRecompute({ now });

    const [uA] = await db.select().from(users).where(eq(users.id, userA));
    const [uB] = await db.select().from(users).where(eq(users.id, userB));
    // Each user's cached norm reflects THAT user's own max access count.
    expect(uA!.userFreqNorm).toBeCloseTo(Math.log1p(100), 5);
    expect(uB!.userFreqNorm).toBeCloseTo(Math.log1p(5), 5);

    // The identical-signal row heats differently per user because the denominator
    // differs — proof the recompute did not cross users' freq norms.
    const rowA = await readRow(aId);
    const rowB = await readRow(bId);
    expect(rowA.heat).not.toBeCloseTo(rowB.heat, 5);
  });
});
