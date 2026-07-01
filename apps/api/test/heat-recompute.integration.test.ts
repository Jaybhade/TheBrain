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
  let memoryRepository: (typeof import('../src/modules/memory/memory.repository.js'))['memoryRepository'];
  let eq: (typeof import('drizzle-orm'))['eq'];

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const schemaMod = await import('../src/db/schema.js');
    const jobMod = await import('../src/modules/memory/heat-recompute-queue.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const drizzleMod = await import('drizzle-orm');
    sql = clientMod.sql;
    db = clientMod.db;
    memories = schemaMod.memories;
    users = schemaMod.users;
    runHeatRecompute = jobMod.runHeatRecompute;
    selectStaleCandidates = jobMod.selectStaleCandidates;
    memoryRepository = repoMod.memoryRepository;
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
      ttlAt?: Date | null;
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
      ttlAt: opts.ttlAt ?? null,
    });
    return id;
  }

  /** Count memory rows for a user — the retention probe (AC2). */
  async function countRows(userId: string): Promise<number> {
    const rows = await db.select().from(memories).where(eq(memories.userId, userId));
    return rows.length;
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

  // ── #133: hysteresis dead-band + per-tier dwell (anti-thrash, §06.5) ──────────

  it('#133 dwell: a demote-worthy WARM row moved 30min ago is SUPPRESSED (30min < 6h dwell)', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');

    // Episodic, last accessed 30d ago, access 3 → recomputed heat ≈ 0.16 (COOL band,
    // and below the 0.29 WARM demote threshold), so the bucketer proposes a demote.
    // But it moved to WARM only 30min ago; WARM dwell is 6h → the move is gated.
    const lastAccessedAt = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const id = await seedMemory(userId, {
      type: 'episodic',
      tier: 'warm',
      heat: 0.45,
      salience: 0.6,
      accessCount: 3,
      lastAccessedAt,
      heatAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000), // stale → a candidate
    });
    // Pin: last automatic move was 30min ago.
    const pinnedAt = new Date(now.getTime() - 30 * 60 * 1000);
    await db.update(memories).set({ tierChangedAt: pinnedAt }).where(eq(memories.id, id));

    const summary = await runHeatRecompute({ now });
    // Heat was still recomputed (the gate suppresses the MOVE, not the recompute)…
    expect(summary.recomputedCount).toBe(1);
    // …but no re-tier happened — the demote is pinned.
    expect(summary.reTieredCount).toBe(0);

    const row = await readRow(id);
    expect(row.tier).toBe('warm'); // SUPPRESSED — still WARM
    expect(row.heat).toBeLessThan(0.3); // heat DID decay (COOL band)
    expect(row.heatAt?.toISOString()).toBe(now.toISOString()); // heat_at advanced
    expect(row.tierChangedAt?.toISOString()).toBe(pinnedAt.toISOString()); // pin unchanged

    // Advance past BOTH the 6h WARM dwell AND the 24h WARM recompute interval (so
    // the row is stale again and gets re-evaluated) → the next run may demote.
    const later = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    expect(later.getTime() - pinnedAt.getTime()).toBeGreaterThan(6 * 60 * 60 * 1000);
    const summary2 = await runHeatRecompute({ now: later });
    expect(summary2.reTieredCount).toBe(1);
    const row2 = await readRow(id);
    expect(row2.tier).toBe('cool'); // dwell elapsed → demoted one band
    expect(row2.tierChangedAt?.toISOString()).toBe(later.toISOString());
  });

  it('#133 jitter: heat inside the 0.02 dead-band across two runs never changes tier', async () => {
    const userId = await seedUser();

    // Craft signals whose recomputed heat sits just under the HOT boundary (0.60)
    // but inside the dead-band (≥ 0.59 = 0.60 − 0.01): a HOT object here must NOT
    // demote (needs heat < 0.59), and a WARM object here must NOT promote (needs
    // heat ≥ 0.61). We drive a HOT row and assert it stays HOT across two cycles.
    // access 1 → freqNorm = ln2; salience 1, fresh access → heat = rec·1·1; pick
    // Δt so rec lands ~0.595. Simpler & robust: seed heat directly and let the
    // recompute land it in-band by using a tiny Δt on a durable type.
    const now1 = new Date('2026-07-01T12:00:00.000Z');
    // semantic (365d hl), salience 1, accessCount 1 → freqNorm=ln2 ⇒ freq=1; fresh
    // (Δt≈0) ⇒ rec≈1 ⇒ heat≈1. To land in-band we age it so rec≈0.595.
    // rec = exp(-ln2/(365·2) · Δd) = 0.595 → Δd = -ln(0.595)·730/ln2 ≈ 546 days.
    const deltaDays = (-Math.log(0.595) * (365 * 2)) / Math.LN2;
    const lastAccessedAt = new Date(now1.getTime() - deltaDays * 24 * 60 * 60 * 1000);
    const id = await seedMemory(userId, {
      type: 'semantic',
      tier: 'hot',
      heat: 0.62,
      salience: 1,
      accessCount: 1,
      lastAccessedAt,
      heatAt: new Date(now1.getTime() - 40 * 24 * 60 * 60 * 1000),
    });
    // Never moved recently — so the ONLY thing keeping it HOT is the dead-band.
    await db
      .update(memories)
      .set({ tierChangedAt: new Date(now1.getTime() - 10 * 24 * 60 * 60 * 1000) })
      .where(eq(memories.id, id));

    // Sanity: the recomputed heat really is inside the [0.59, 0.61) dead-band.
    const heat1 = computeHeat(
      { type: 'semantic', lastAccessedMsAgo: deltaDays * 24 * 60 * 60 * 1000, accessCount: 1, salience: 1 },
      Math.LN2,
    );
    expect(heat1).toBeGreaterThanOrEqual(0.59);
    expect(heat1).toBeLessThan(0.61);

    const s1 = await runHeatRecompute({ now: now1 });
    expect(s1.reTieredCount).toBe(0);
    expect((await readRow(id)).tier).toBe('hot'); // in-band → no migrate

    // Second run a day later (dwell long elapsed): heat still in-band → still HOT.
    const now2 = new Date(now1.getTime() + 24 * 60 * 60 * 1000);
    const s2 = await runHeatRecompute({ now: now2 });
    expect(s2.reTieredCount).toBe(0);
    expect((await readRow(id)).tier).toBe('hot'); // still no thrash
  });

  it('#133 recall bypass: a recall snaps a within-dwell / just-demoted row to HOT instantly', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');

    // A COOL row that just moved (within its 24h dwell) and whose heat is cold —
    // the automatic gate would NEVER promote it now. A recall must ignore both the
    // dwell AND the band and force it straight to HOT (#131, §06.3).
    const id = await seedMemory(userId, {
      type: 'episodic',
      tier: 'cool',
      heat: 0.15,
      salience: 0.6,
      accessCount: 1,
      lastAccessedAt: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 60 * 1000),
    });
    await db
      .update(memories)
      .set({ tierChangedAt: new Date(now.getTime() - 30 * 60 * 1000) }) // pinned 30min ago
      .where(eq(memories.id, id));

    // recordAccess is #131's on-access re-warm — forced HOT regardless of heat/dwell.
    const rewarmed = await memoryRepository.recordAccess(userId, id, 0.15);
    expect(rewarmed).not.toBeNull();
    expect(rewarmed!.tier).toBe('hot'); // recall ALWAYS wins — instant promote

    const row = await readRow(id);
    expect(row.tier).toBe('hot'); // persisted HOT despite being within its COOL dwell
    expect(row.accessCount).toBe(2); // bumped by the re-warm
  });

  // ── #134: forgetting GC — TTL-accelerated decay, never deletes source (§06.7) ──

  it('#134 AC1/AC2: an OVERDUE object decays LOWER than a no-TTL twin, and BOTH rows survive', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');

    // Two objects with IDENTICAL heat signals. The only difference: `overdue` has a
    // `ttl_at` 20 days in the PAST (past deadline → accelerated λ); `neverExpires`
    // has ttl_at = null (base decay). Same age/access/salience/type otherwise.
    const lastAccessedAt = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const heatAt = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000); // way stale → candidates
    const common = {
      type: 'episodic',
      tier: 'warm',
      heat: 0.45,
      salience: 0.6,
      accessCount: 3,
      lastAccessedAt,
      heatAt,
    } as const;

    const overdueId = await seedMemory(userId, {
      ...common,
      ttlAt: new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000), // 20d overdue
    });
    const neverExpiresId = await seedMemory(userId, { ...common, ttlAt: null });

    await runHeatRecompute({ now });

    const overdue = await readRow(overdueId);
    const neverExpires = await readRow(neverExpiresId);

    // AC1: accelerated decay — the overdue object is MEASURABLY cooler than its twin.
    expect(overdue.heat).toBeLessThan(neverExpires.heat);
    // …and it demotes AT LEAST as far (never a hotter tier than the on-time twin).
    const TIER_RANK = { hot: 0, warm: 1, cool: 2, cold: 3, frozen: 4 } as const;
    expect(TIER_RANK[overdue.tier as keyof typeof TIER_RANK]).toBeGreaterThanOrEqual(
      TIER_RANK[neverExpires.tier as keyof typeof TIER_RANK],
    );

    // AC2: NEITHER row was deleted — heat/tier changed, but both still SELECT-able.
    expect(overdue).toBeTruthy();
    expect(neverExpires).toBeTruthy();
    expect(await countRows(userId)).toBe(2);
  });

  it('#134 AC2: a MAXIMALLY-overdue object (heat≈0) is retained physically in COOL — never deleted', async () => {
    const userId = await seedUser();
    const now = new Date('2026-07-01T12:00:00.000Z');

    // A prospective item (3d half-life) last touched long ago, with a ttl_at years
    // in the past → a huge overdueDays → λ_eff drives heat toward 0. It must NOT be
    // deleted, and (Phase 1 below-COOL floor from #132) must stay physically in COOL.
    const id = await seedMemory(userId, {
      type: 'prospective',
      tier: 'warm',
      heat: 0.4,
      salience: 0.6,
      accessCount: 3,
      lastAccessedAt: new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000),
      heatAt: new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000),
      ttlAt: new Date(now.getTime() - 2 * 365 * 24 * 60 * 60 * 1000), // ~2y overdue
    });

    await runHeatRecompute({ now });

    // The row is STILL THERE (AC2 — the forgetting GC never issues a DELETE).
    const row = await readRow(id);
    expect(row).toBeTruthy();
    expect(await countRows(userId)).toBe(1);
    // Heat cratered toward 0 …
    expect(row.heat).toBeLessThan(0.04);
    // … but the Phase-1 floor keeps it physically COOL (cold/frozen ⇒ cool), present.
    expect(row.tier).toBe('cool');
    // Still active (not soft-deleted either — that's #76/#111, not the GC).
    expect(row.status).toBe('active');
  });
});

/**
 * Structural no-hard-delete proof (§06.7 invariant, AC2, #134): the whole point of
 * the forgetting GC is that it NEVER issues a DELETE on a source memory row — it
 * only lowers heat/tier/index-priority. This static assertion reads the recompute
 * module's SOURCE and proves it contains no delete against `memories`, independent
 * of any DB. The ONLY legitimate hard-delete in the codebase is #111's purge-queue
 * (tombstones), which #134 does not touch.
 */
describe('#134 forgetting GC issues NO hard-delete (§06.7 invariant)', () => {
  it('the heat-recompute module never deletes a memory row', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const modulePath = fileURLToPath(
      new URL('../src/modules/memory/heat-recompute-queue.ts', import.meta.url),
    );
    const source = await readFile(modulePath, 'utf8');
    // No Drizzle delete builder and no raw DELETE anywhere in the recompute path.
    expect(source).not.toMatch(/\.delete\s*\(/);
    expect(source).not.toMatch(/\bDELETE\b/i);
  });
});
