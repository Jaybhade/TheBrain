import { PgBoss, type Job } from 'pg-boss';
import { and, eq, gte, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { consolidationProgress, memories, users } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { selectStaleCandidates } from './heat-recompute-queue.js';
import { runJ1 } from './consolidation/j1.js';
import { runJ2 } from './consolidation/j2.js';
import { runJ3 } from './consolidation/j3.js';
import { runJ4 } from './consolidation/j4.js';
import { runJ5 } from './consolidation/j5.js';
import { runJ6 } from './consolidation/j6.js';

/**
 * Nightly consolidation — scheduler + resumable harness (#197, ADR-0008 §08.3).
 * This is ticket 1 of epic #15: the per-user nightly trigger and the durability
 * skeleton the six consolidation jobs (J1 compaction, J2 summarize, J3 decay &
 * re-tier, J4 Hebbian strengthening, J5 belief migration, J6 insight mining) plug
 * into. It shipped every job as a NO-OP stub; the sibling tickets fill them in.
 *
 * The design (ADR-0008): a single per-user pg-boss workflow, scheduled at ~03:00
 * in the user's local timezone (`users.tz`, from #116 — do NOT add a second tz
 * column), idempotent on `(user_id, night)`, short-circuiting on a quiet day, and
 * resumable job-by-job via a persisted `consolidation_progress` row. Durability +
 * resumability are EMULATED on pg-boss (no Temporal in Phase 1); "nightly
 * consolidation runs unattended for 14 nights with zero data-loss" is a Phase-1
 * exit criterion (§13.2), so resume-after-crash is a first-class, tested property.
 *
 * Mirrors {@link ./heat-recompute-queue.ts}: an exported, hermetically-testable
 * core ({@link runConsolidationForUserNight} over injected {@link ConsolidationDeps},
 * with a fixed clock) plus a thin pg-boss worker that schedules the per-user tick.
 */

export const CONSOLIDATION_QUEUE = 'nightly-consolidation';

/** Same retry/backoff policy as the sibling queues; the workflow is idempotent + resumable. */
const QUEUE_OPTIONS = { retryLimit: 3, retryBackoff: true } as const;

/**
 * The ordered consolidation jobs (§08, ADR-0008): J1 compaction, J2 abstraction
 * roll-up, J3 decay/re-tier, J4 Hebbian link strengthening + edge decay/prune
 * (#260 — slotted between J3 and J5 once the #259 co-activation log landed), J5
 * belief migration, J6 insight mining. The full §08 job roster.
 */
export const CONSOLIDATION_JOBS = ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'] as const;
export type ConsolidationJob = (typeof CONSOLIDATION_JOBS)[number];

/** Progress sentinel: the whole night finished — re-running it is a safe no-op. */
export const NIGHT_COMPLETE = 'complete';

/**
 * The jobs still to run given the last one that completed (the resume cursor).
 * `null` (nothing done) ⇒ the whole ordered list; a known job ⇒ everything AFTER
 * it (so J1–J2 are never re-run when resuming at J3); `'complete'` ⇒ nothing; an
 * UNKNOWN value ⇒ start over from J1 (safe: the jobs are idempotent by ticket).
 */
export function jobsAfter(lastCompleted: string | null): ConsolidationJob[] {
  if (lastCompleted === NIGHT_COMPLETE) return [];
  if (lastCompleted === null) return [...CONSOLIDATION_JOBS];
  const idx = CONSOLIDATION_JOBS.indexOf(lastCompleted as ConsolidationJob);
  if (idx === -1) return [...CONSOLIDATION_JOBS];
  return CONSOLIDATION_JOBS.slice(idx + 1);
}

/** The user-LOCAL calendar date (YYYY-MM-DD) of `now` in `tz` — the "night" key. */
export function nightKey(now: Date, tz: string): string {
  // `en-CA` renders ISO-style YYYY-MM-DD; the timeZone option applies the tz's
  // current offset (DST included) via the IANA database — no dependency needed.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** The local hour (0–23) of `now` in `tz`. */
export function localHour(now: Date, tz: string): number {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hour12: false }).format(now),
  );
  return hour % 24; // some engines render midnight as "24"
}

/** Is it the scheduled consolidation hour (~03:00) in `tz` right now? */
export function isConsolidationHour(now: Date, tz: string, hour: number): boolean {
  return localHour(now, tz) === hour;
}

/** The per-night workflow's side-effect seams, injected so the core is unit-testable. */
export interface ConsolidationDeps {
  /** The last completed job for `(userId, night)`, or null if none / no row yet. */
  loadProgress(userId: string, night: string): Promise<string | null>;
  /** Upsert the progress row's `last_completed_job` (idempotent on the PK). */
  saveProgress(userId: string, night: string, lastCompletedJob: string): Promise<void>;
  /** Quiet day (§08.3 ⓪): no captures that day AND no due re-tier ⇒ skip all jobs. */
  isQuietDay(userId: string, night: string, now: Date): Promise<boolean>;
  /** Execute one job (no-op stubs in this ticket; sibling tickets fill them in). */
  runJob(job: ConsolidationJob, ctx: { userId: string; night: string; now: Date }): Promise<void>;
}

/** The outcome of one night's run, for the audit log + tests. */
export interface ConsolidationRunResult {
  /** True iff the night short-circuited as a quiet day (no jobs ran). */
  shortCircuited: boolean;
  /** True iff the night was ALREADY complete (re-run is a no-op). */
  alreadyComplete: boolean;
  /** The jobs that actually ran this invocation (empty on resume-to-end / quiet / done). */
  jobsRun: ConsolidationJob[];
}

/**
 * Run one user's night (§08.3), idempotently and resumably:
 *  - if the night is already `'complete'`, do nothing (safe re-run / singleton win);
 *  - else, ONLY when nothing has run yet, apply the quiet-day short-circuit —
 *    record the night complete and exit before spawning any job;
 *  - otherwise run the jobs AFTER the last completed one (resume point), recording
 *    progress AFTER each job so a crash resumes at the next unfinished job; then
 *    mark the night complete.
 * The clock is injected so tests drive it deterministically.
 */
export async function runConsolidationForUserNight(
  deps: ConsolidationDeps,
  { userId, night, now }: { userId: string; night: string; now: Date },
): Promise<ConsolidationRunResult> {
  const last = await deps.loadProgress(userId, night);
  if (last === NIGHT_COMPLETE) {
    return { shortCircuited: false, alreadyComplete: true, jobsRun: [] };
  }

  // Quiet-day short-circuit only for a FRESH night: a run that already started
  // (last !== null) has committed to the night and must resume its jobs.
  if (last === null && (await deps.isQuietDay(userId, night, now))) {
    await deps.saveProgress(userId, night, NIGHT_COMPLETE);
    return { shortCircuited: true, alreadyComplete: false, jobsRun: [] };
  }

  const jobsRun: ConsolidationJob[] = [];
  for (const job of jobsAfter(last)) {
    await deps.runJob(job, { userId, night, now });
    // Record only AFTER the job completes, so a crash mid-job leaves it un-recorded
    // and the next run re-executes exactly that job (never the ones before it).
    await deps.saveProgress(userId, night, job);
    jobsRun.push(job);
  }
  await deps.saveProgress(userId, night, NIGHT_COMPLETE);
  return { shortCircuited: false, alreadyComplete: false, jobsRun };
}

// ─── Production deps (DB-backed) ──────────────────────────────────────────────

/** Load `last_completed_job` for a night, or null when no progress row exists. */
async function loadProgress(userId: string, night: string): Promise<string | null> {
  const [row] = await db
    .select({ lastCompletedJob: consolidationProgress.lastCompletedJob })
    .from(consolidationProgress)
    .where(and(eq(consolidationProgress.userId, userId), eq(consolidationProgress.night, night)))
    .limit(1);
  return row ? row.lastCompletedJob : null;
}

/** Upsert the progress row on `(user_id, night)` — re-recording a job overwrites. */
async function saveProgress(userId: string, night: string, lastCompletedJob: string): Promise<void> {
  await db
    .insert(consolidationProgress)
    .values({ userId, night, lastCompletedJob, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [consolidationProgress.userId, consolidationProgress.night],
      set: { lastCompletedJob, updatedAt: new Date() },
    });
}

/**
 * Quiet-day predicate (§08.3 ⓪): true when the user has NO captures in the last
 * 24h AND NO memory due a re-tier. A quiet day is skipped entirely (nothing to
 * consolidate). The 24h window is a Phase-1 proxy for "that day" — J1 (which
 * clusters "the day's captures", #198) refines the exact local-day boundaries.
 */
async function isQuietDay(userId: string, _night: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const [captures] = await db
    .select({ n: sql<number>`count(*)` })
    .from(memories)
    .where(and(eq(memories.userId, userId), gte(memories.createdAt, since)));
  if (Number(captures?.n ?? 0) > 0) return false;

  // Any stale re-tier candidate means J3 has work — not a quiet day.
  const dueReTier = await selectStaleCandidates(userId, now, 1);
  return dueReTier.length === 0;
}

/**
 * Dispatch one consolidation job. J1 (same-moment compaction, #198), J2
 * (abstraction roll-up, #199), J3 (decay/re-tier, #200), J4 (Hebbian link
 * strengthening + edge decay/prune, #260), J5 (belief migration, #201) and J6
 * (insight mining, #202) are all implemented — the full §08 job set.
 */
async function runJob(
  job: ConsolidationJob,
  ctx: { userId: string; night: string; now: Date },
): Promise<void> {
  if (job === 'J1') {
    await runJ1({ userId: ctx.userId, now: ctx.now });
    return;
  }
  if (job === 'J2') {
    await runJ2({ userId: ctx.userId, now: ctx.now });
    return;
  }
  if (job === 'J3') {
    await runJ3({ userId: ctx.userId, now: ctx.now });
    return;
  }
  if (job === 'J4') {
    await runJ4({ userId: ctx.userId, now: ctx.now });
    return;
  }
  if (job === 'J5') {
    await runJ5({ userId: ctx.userId, now: ctx.now });
    return;
  }
  if (job === 'J6') {
    await runJ6({ userId: ctx.userId, night: ctx.night, now: ctx.now });
    return;
  }
  logger.debug({ job, userId: ctx.userId, night: ctx.night }, 'consolidation job stub (no-op)');
}

/** The process-wide production deps for the nightly workflow. */
export const productionConsolidationDeps: ConsolidationDeps = {
  loadProgress,
  saveProgress,
  isQuietDay,
  runJob,
};

// ─── pg-boss worker + per-user scheduling ─────────────────────────────────────

/** The payload of one enqueued night. */
interface ConsolidationJobData {
  userId: string;
  night: string;
}

/**
 * One scheduler tick: enqueue a night for every user whose LOCAL time is currently
 * the consolidation hour (~03:00). The `singletonKey = consolidate:<user>:<night>`
 * makes a double-schedule (or an overlapping tick) collapse to ONE job per user
 * per night (§08.3). Null `tz` ⇒ UTC. Exported + clock-injectable for tests.
 */
export async function runConsolidationTick(
  boss: Pick<PgBoss, 'send'>,
  { now }: { now: Date } = { now: new Date() },
): Promise<{ enqueued: number }> {
  // Suspended accounts (#267) get NO consolidation night — filtered here at the
  // enqueue point so a suspended user's nightly workflow never spawns. Nightly
  // resumes automatically on reactivation (this predicate simply passes again).
  const rows = await db
    .select({ id: users.id, tz: users.tz })
    .from(users)
    .where(eq(users.status, 'active'));
  let enqueued = 0;
  for (const user of rows) {
    const tz = user.tz ?? 'UTC';
    if (!isConsolidationHour(now, tz, env.CONSOLIDATION_LOCAL_HOUR)) continue;
    const night = nightKey(now, tz);
    await boss.send(
      CONSOLIDATION_QUEUE,
      { userId: user.id, night } satisfies ConsolidationJobData,
      { singletonKey: `consolidate:${user.id}:${night}` },
    );
    enqueued += 1;
  }
  return { enqueued };
}

let bossPromise: Promise<PgBoss> | null = null;

/**
 * The consolidation worker needs pg-boss scheduling (a cron tick), which the
 * shared encode/reminders instance disables — so, like the heat-recompute job, it
 * gets its OWN tiny schedule-enabled pg-boss instance. Started once per process.
 */
async function getConsolidationBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({ connectionString: env.DATABASE_URL, max: 1 });
      boss.on('error', (error: unknown) =>
        logger.error({ err: error }, 'nightly-consolidation pg-boss error'),
      );
      await boss.start();
      await boss.createQueue(CONSOLIDATION_QUEUE, QUEUE_OPTIONS);
      return boss;
    })();
  }
  return bossPromise;
}

let workerStarted = false;

/**
 * Register the consolidation worker and schedule the tick on
 * `CONSOLIDATION_SCHEDULE_CRON` (default hourly). Each tick enqueues the due users'
 * nights; each night job runs {@link runConsolidationForUserNight} with the
 * production deps. Idempotent: a second call is a no-op. Called on API boot.
 */
export async function startConsolidationWorker(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  const boss = await getConsolidationBoss();

  // Route the user-night through the multi-agent supervisor (#250, ADR-0009):
  // intent=nightly → consolidator agent → runConsolidationForUserNight, so nightly
  // (the expensive path) debits contract budgets and emits hop traces like every
  // other intent. Imported DYNAMICALLY at the call site to break the static import
  // cycle (consolidation-queue → supervisor → agents/index → consolidation-queue).
  // Behaviour-preserving: the consolidator's `resume` failure policy makes the
  // supervisor RE-THROW on failure, so pg-boss retries the night from its persisted
  // resume cursor exactly as the pre-flip inline call did.
  const { supervisedNightly } = await import('../../platform/agents/supervisor.js');

  await boss.work<ConsolidationJobData>(CONSOLIDATION_QUEUE, async (jobs: Job<ConsolidationJobData>[]) => {
    for (const job of jobs) {
      const { userId, night } = job.data;
      const result = await supervisedNightly({
        userId,
        payload: { userId, night, now: new Date().toISOString() },
      });
      logger.info({ userId, night, ...result }, 'nightly consolidation ran for user-night');
    }
  });

  // The tick itself runs on cron and fans out to the due users. Its queue must
  // exist before we work / schedule it.
  const tickQueue = `${CONSOLIDATION_QUEUE}-tick`;
  await boss.createQueue(tickQueue, QUEUE_OPTIONS);
  await boss.work(tickQueue, async () => {
    await runConsolidationTick(boss, { now: new Date() });
  });
  await boss.schedule(tickQueue, env.CONSOLIDATION_SCHEDULE_CRON);

  logger.info({ cron: env.CONSOLIDATION_SCHEDULE_CRON }, 'nightly-consolidation worker started');
}

/** Gracefully stop the consolidation pg-boss instance (test teardown / shutdown). */
export async function stopConsolidationQueue(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  workerStarted = false;
  await boss
    .stop({ graceful: true, close: true })
    .catch((error: unknown) => logger.warn({ err: error }, 'error stopping nightly-consolidation pg-boss'));
}
