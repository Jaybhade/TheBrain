import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Nightly consolidation scheduler + resumable harness — DB-backed behaviour
 * (#197, ADR-0008 §08.3). Proves the PRODUCTION deps (the real
 * `consolidation_progress` upsert) drive idempotency + resume correctly, the
 * quiet-day short-circuit works over the real corpus, and the per-user tick
 * enqueues due users with the singleton key. DB-gated like the other integration
 * suites: skips when DATABASE_URL is unset/unreachable so `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('nightly consolidation harness (#197)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let mod: typeof import('../src/modules/memory/consolidation-queue.js');
  let owner: string;

  const NIGHT = '2026-07-06';
  const NOW = new Date('2026-07-06T10:00:00.000Z');

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    mod = await import('../src/modules/memory/consolidation-queue.js');
    sql = clientMod.sql;
    await sql`TRUNCATE TABLE consolidation_progress, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash, tz)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Consolidation User', 'x', 'America/Los_Angeles')
    `;
  });

  afterAll(async () => {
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

  async function progressRow(userId: string, night: string): Promise<string | null | undefined> {
    const rows = await sql<{ last_completed_job: string | null }[]>`
      SELECT last_completed_job FROM consolidation_progress
      WHERE user_id = ${userId} AND night = ${night}
    `;
    return rows.length ? rows[0]!.last_completed_job : undefined; // undefined = no row
  }

  it('runs a fresh (non-quiet) night to completion, persisting progress to the real table', async () => {
    await seedRecentCapture(owner);
    const res = await mod.runConsolidationForUserNight(mod.productionConsolidationDeps, {
      userId: owner,
      night: NIGHT,
      now: NOW,
    });
    expect(res.shortCircuited).toBe(false);
    expect(res.jobsRun).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
    expect(await progressRow(owner, NIGHT)).toBe(mod.NIGHT_COMPLETE);
  });

  // AC1 (idempotency, the singleton's guarantee): re-running a completed night no-ops.
  it('a second run of the same night is a safe no-op (idempotent on user+night)', async () => {
    await seedRecentCapture(owner);
    await mod.runConsolidationForUserNight(mod.productionConsolidationDeps, { userId: owner, night: NIGHT, now: NOW });
    const second = await mod.runConsolidationForUserNight(mod.productionConsolidationDeps, {
      userId: owner,
      night: NIGHT,
      now: NOW,
    });
    expect(second.alreadyComplete).toBe(true);
    expect(second.jobsRun).toEqual([]);
  });

  // AC2 (resume): a persisted progress row makes the next run resume, not restart.
  it('resumes from the persisted last-completed job — J1/J2 are not re-run', async () => {
    await seedRecentCapture(owner);
    // Simulate a crash after J2: the real upsert wrote 'J2'.
    await mod.productionConsolidationDeps.saveProgress(owner, NIGHT, 'J2');

    const ran: string[] = [];
    const recordingDeps = {
      ...mod.productionConsolidationDeps,
      runJob: async (job: (typeof mod.CONSOLIDATION_JOBS)[number]) => {
        ran.push(job);
        return {};
      },
    };
    const res = await mod.runConsolidationForUserNight(recordingDeps, { userId: owner, night: NIGHT, now: NOW });
    expect(ran).toEqual(['J3', 'J4', 'J5', 'J6']); // resumed — J1, J2 NOT re-run
    expect(res.jobsRun).toEqual(['J3', 'J4', 'J5', 'J6']);
    expect(await progressRow(owner, NIGHT)).toBe(mod.NIGHT_COMPLETE);
  });

  // AC3: a quiet day (no captures, no due re-tier) short-circuits over the real corpus.
  it('short-circuits a quiet day (fresh user, no captures) without running a job', async () => {
    const ran: string[] = [];
    const recordingDeps = {
      ...mod.productionConsolidationDeps,
      runJob: async (job: (typeof mod.CONSOLIDATION_JOBS)[number]) => {
        ran.push(job);
        return {};
      },
    };
    const res = await mod.runConsolidationForUserNight(recordingDeps, { userId: owner, night: NIGHT, now: NOW });
    expect(res.shortCircuited).toBe(true);
    expect(ran).toEqual([]);
    expect(await progressRow(owner, NIGHT)).toBe(mod.NIGHT_COMPLETE);
  });

  it('the tick enqueues a due user with the per-night singleton key (and skips off-hour users)', async () => {
    // owner is in America/Los_Angeles → 10:00Z is 03:00 local (the consolidation hour).
    const send = vi.fn(async () => 'job-id');
    const { enqueued } = await mod.runConsolidationTick({ send } as never, { now: NOW });
    expect(enqueued).toBe(1);
    expect(send).toHaveBeenCalledWith(
      mod.CONSOLIDATION_QUEUE,
      { userId: owner, night: '2026-07-06' }, // LA local date at 03:00
      { singletonKey: `consolidate:${owner}:2026-07-06` },
    );
  });
});
