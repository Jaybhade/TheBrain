import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Consolidation run-audit + incident ledger — DB-backed behaviour (#309, §13.2
 * exit criterion 3). Criterion 3 has two clauses: "runs unattended 14 nights" (the
 * streak, already observable) and "zero data-loss incidents" (measured NOWHERE
 * before this). These prove the PRODUCTION path persists ONE `consolidation_run`
 * row per night with per-job counts + outcome, that a caught error is a STICKY
 * incident that survives a clean resume (a broken night never reads as clean), and
 * that `GET /admin/stats` surfaces `exitGate.consolidationIncidents14d` windowed by
 * the injected `now` (an incident 15 nights ago is excluded — proven with a FROZEN
 * `now`, no wall-clock flake, M10). DB-gated: skips when Postgres is unreachable.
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

interface RunRow {
  outcome: string;
  counts: Record<string, Record<string, number>>;
  attempts: number;
  incident: boolean;
  error: string | null;
  resumed_from: string | null;
}

describe.skipIf(!dbReachable)('consolidation run-audit + incident ledger (#309)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let mod: typeof import('../src/modules/memory/consolidation-queue.js');
  let adminService: (typeof import('../src/modules/admin/admin.service.js'))['adminService'];
  let app: import('express').Express;
  let owner: string;

  const NIGHT = '2026-07-06';
  const NOW = new Date('2026-07-06T10:00:00.000Z');

  // A frozen clock so the 14-night window boundary is deterministic (M10). The
  // trailing-14-night cutoff is `2026-07-05` (14 days before this), so a night on
  // `2026-07-05` is IN the window and `2026-07-04` (15 nights ago) is OUT.
  const FROZEN_NOW = new Date('2026-07-19T12:00:00.000Z');

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    mod = await import('../src/modules/memory/consolidation-queue.js');
    adminService = (await import('../src/modules/admin/admin.service.js')).adminService;
    app = (await import('../src/app.js')).createApp();
    sql = clientMod.sql;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, consolidation_run, consolidation_progress, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash, tz)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Audit User', 'x', 'America/Los_Angeles')
    `;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** A recent capture so the day is NOT quiet (there is something to consolidate). */
  async function seedRecentCapture(userId: string): Promise<void> {
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text,
        heat, tier, salience, confidence, created_at)
      VALUES (${randomUUID()}, ${userId}, 'semantic', 'active', 'encoded', 'text',
        'a recent note', 'a recent note', 0.5, 'cool', 0.5, 0.7, now())
    `;
  }

  async function runRow(userId: string, night: string): Promise<RunRow | undefined> {
    const rows = await sql<RunRow[]>`
      SELECT outcome, counts, attempts, incident, error, resumed_from
      FROM consolidation_run WHERE user_id = ${userId} AND night = ${night}
    `;
    return rows.length ? rows[0]! : undefined;
  }

  /** Seed a bare `consolidation_run` row (incident or not) on a given night. */
  async function seedRun(userId: string, night: string, incident: boolean): Promise<void> {
    await sql`
      INSERT INTO consolidation_run (user_id, night, outcome, counts, attempts, incident, created_at, updated_at)
      VALUES (${userId}, ${night}, ${incident ? 'error' : 'complete'}, '{}'::jsonb, 1, ${incident}, now(), now())
    `;
  }

  // AC1: after a night runs, a durable run record exists with per-job counts + null error.
  it('persists a complete run-audit row with per-job counts and a null error', async () => {
    await seedRecentCapture(owner);
    await mod.runConsolidationForUserNight(mod.productionConsolidationDeps, {
      userId: owner,
      night: NIGHT,
      now: NOW,
    });
    const row = await runRow(owner, NIGHT);
    expect(row).toBeDefined();
    expect(row!.outcome).toBe('complete');
    expect(row!.incident).toBe(false);
    expect(row!.error).toBeNull();
    expect(row!.attempts).toBe(1);
    expect(row!.resumed_from).toBeNull(); // fresh night
    // Every job that ran contributed a tally keyed by job (real J*Result counts).
    expect(Object.keys(row!.counts).sort()).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
  });

  // AC2: a quiet day records a DISTINCT `quiet` outcome (not a silent gap).
  it('records a quiet outcome for a quiet day (no captures)', async () => {
    await mod.runConsolidationForUserNight(mod.productionConsolidationDeps, {
      userId: owner,
      night: NIGHT,
      now: NOW,
    });
    const row = await runRow(owner, NIGHT);
    expect(row!.outcome).toBe('quiet');
    expect(row!.incident).toBe(false);
    expect(row!.counts).toEqual({});
  });

  // AC2 (the core #309 guarantee): a night that throws records `error` + incident,
  // and a clean resume is STICKY — outcome flips to complete, attempts bumps, but the
  // incident flag stays true, so a broken-then-resumed night is never indistinguishable
  // from a clean one.
  it('records a sticky incident: an errored night that resumes clean stays flagged', async () => {
    await seedRecentCapture(owner);

    // Attempt 1: J1–J3 record fine, J4 throws — the invocation must re-throw.
    const failingDeps = {
      ...mod.productionConsolidationDeps,
      runJob: async (job: (typeof mod.CONSOLIDATION_JOBS)[number]) => {
        if (job === 'J4') throw new Error('injected J4 failure');
        return { ran: 1 };
      },
    };
    await expect(
      mod.runConsolidationForUserNight(failingDeps, { userId: owner, night: NIGHT, now: NOW }),
    ).rejects.toThrow('injected J4 failure');

    const errored = await runRow(owner, NIGHT);
    expect(errored!.outcome).toBe('error');
    expect(errored!.incident).toBe(true);
    expect(errored!.attempts).toBe(1);
    expect(errored!.error).toContain('injected J4 failure');
    expect(Object.keys(errored!.counts).sort()).toEqual(['J1', 'J2', 'J3']); // up to the failure

    // Attempt 2 (pg-boss retry): resumes from the J3 cursor and completes cleanly.
    const cleanDeps = {
      ...mod.productionConsolidationDeps,
      runJob: async (_job: (typeof mod.CONSOLIDATION_JOBS)[number]) => ({ ran: 1 }),
    };
    await mod.runConsolidationForUserNight(cleanDeps, { userId: owner, night: NIGHT, now: NOW });

    const resumed = await runRow(owner, NIGHT);
    expect(resumed!.outcome).toBe('complete'); // resumed clean
    expect(resumed!.attempts).toBe(2); // recorded on both attempts
    expect(resumed!.incident).toBe(true); // STICKY — the night is never marked clean
    expect(resumed!.error).toBeNull();
    expect(resumed!.resumed_from).toBe('J3'); // resumed from the persisted cursor
  });

  // AC3: consolidationIncidents14d counts incidents inside the trailing 14 nights;
  // an incident 15 nights ago is EXCLUDED, and a non-incident night never counts.
  it('exposes consolidationIncidents14d windowed by now — 15 nights ago is excluded', async () => {
    await seedRun(owner, '2026-07-05', true); // 14 nights before FROZEN_NOW → INCLUDED
    await seedRun(owner, '2026-07-04', true); // 15 nights before FROZEN_NOW → EXCLUDED
    await seedRun(owner, '2026-07-10', false); // in-window but clean → not an incident

    const stats = await adminService.getStats(FROZEN_NOW);
    expect(stats.exitGate.consolidationIncidents14d).toBe(1);
    // The streak metric is unchanged — this is an ADDITIVE field beside it.
    expect(typeof stats.exitGate.consolidationStreakNights).toBe('number');
  });

  // AC3: `GET /admin/stats` exposes the field alongside the streak (real HTTP surface).
  it('exposes exitGate.consolidationIncidents14d over HTTP', async () => {
    const email = `sa-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'SA' });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = 'superadmin' WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    const token = login.body.data.tokens.accessToken as string;

    const res = await request(app).get('/api/admin/stats').set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    expect(typeof res.body.data.exitGate.consolidationIncidents14d).toBe('number');
    expect(res.body.data.exitGate.consolidationIncidents14d).toBe(0);
  });
});
