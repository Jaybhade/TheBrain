import { describe, expect, it } from 'vitest';
import {
  CONSOLIDATION_JOBS,
  type ConsolidationDeps,
  type ConsolidationJob,
  type ConsolidationRunAudit,
  NIGHT_COMPLETE,
  isConsolidationHour,
  jobsAfter,
  localHour,
  nightKey,
  runConsolidationForUserNight,
} from './consolidation-queue.js';

/**
 * Hermetic tests for the §08.3 consolidation scheduler + resumable harness (#197).
 * The workflow core runs over injected {@link ConsolidationDeps} with a fixed
 * clock, so resume / quiet-day / idempotency are proven with no DB or network.
 * (The true pg-boss singleton concurrency + the migration are exercised by the
 * DB-gated integration suite.)
 */

const NIGHT = '2026-07-06';
const NOW = new Date('2026-07-06T10:00:00.000Z');

/** An in-memory progress store + job-run recorder standing in for the DB deps. */
function harness(initialProgress: string | null = null, quiet = false) {
  let progress = initialProgress;
  const ranJobs: ConsolidationJob[] = [];
  const saves: string[] = [];
  const audits: ConsolidationRunAudit[] = [];
  const deps: ConsolidationDeps = {
    loadProgress: async () => progress,
    saveProgress: async (_u, _n, job) => {
      progress = job;
      saves.push(job);
    },
    isQuietDay: async () => quiet,
    // Each job reports a deterministic per-job tally so the aggregate is assertable.
    runJob: async (job) => {
      ranJobs.push(job);
      return { ran: 1, [`${job}count`]: 2 };
    },
    recordRun: async (audit) => {
      audits.push(audit);
    },
  };
  return { deps, ranJobs, saves, audits, get progress() { return progress; } };
}

describe('jobsAfter (resume cursor)', () => {
  it('null (nothing done) → the whole ordered list', () => {
    expect(jobsAfter(null)).toEqual([...CONSOLIDATION_JOBS]);
  });

  it('a completed job → only the jobs AFTER it (J1–J3 never re-run when resuming at J4)', () => {
    expect(jobsAfter('J2')).toEqual(['J3', 'J4', 'J5', 'J6']);
    expect(jobsAfter('J3')).toEqual(['J4', 'J5', 'J6']);
    expect(jobsAfter('J6')).toEqual([]);
  });

  it('the complete sentinel → nothing', () => {
    expect(jobsAfter(NIGHT_COMPLETE)).toEqual([]);
  });

  it('an unknown value → start over from J1 (safe, jobs are idempotent)', () => {
    expect(jobsAfter('J7')).toEqual([...CONSOLIDATION_JOBS]); // J7 does not exist
    expect(jobsAfter('garbage')).toEqual([...CONSOLIDATION_JOBS]);
  });

  it('the ordered set is the full J1–J6 roster (J4 Hebbian landed in #260)', () => {
    expect(CONSOLIDATION_JOBS).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
  });
});

describe('runConsolidationForUserNight', () => {
  it('a fresh night runs every job in order, then marks complete', async () => {
    const h = harness(null);
    const res = await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(res.jobsRun).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
    expect(h.ranJobs).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
    // Progress is recorded AFTER each job, ending at the complete sentinel.
    expect(h.saves).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6', NIGHT_COMPLETE]);
    expect(h.progress).toBe(NIGHT_COMPLETE);
  });

  // AC2: resume — J1/J2 are NOT re-run, J3 resumes.
  it('resumes after the last completed job — never re-running finished ones', async () => {
    const h = harness('J2'); // crashed after J2 completed
    const res = await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(res.jobsRun).toEqual(['J3', 'J4', 'J5', 'J6']);
    expect(h.ranJobs).toEqual(['J3', 'J4', 'J5', 'J6']); // J1, J2 NOT re-run
    expect(h.progress).toBe(NIGHT_COMPLETE);
  });

  // AC1 (idempotent) / singleton complement: a completed night is a safe no-op.
  it('a completed night is a no-op (safe re-run / singleton loser)', async () => {
    const h = harness(NIGHT_COMPLETE);
    const res = await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(res.alreadyComplete).toBe(true);
    expect(res.jobsRun).toEqual([]);
    expect(h.ranJobs).toEqual([]);
    expect(h.saves).toEqual([]);
  });

  // AC3: quiet day short-circuits without invoking any job.
  it('short-circuits a quiet day — records the night, runs no jobs', async () => {
    const h = harness(null, /* quiet */ true);
    const res = await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(res.shortCircuited).toBe(true);
    expect(h.ranJobs).toEqual([]);
    expect(h.saves).toEqual([NIGHT_COMPLETE]); // night recorded complete without any job
  });

  it('does NOT re-apply the quiet-day short-circuit to an already-started night', async () => {
    // Resuming (progress J1) must run remaining jobs even if "quiet" now reads true.
    const h = harness('J1', /* quiet */ true);
    const res = await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(res.shortCircuited).toBe(false);
    expect(h.ranJobs).toEqual(['J2', 'J3', 'J4', 'J5', 'J6']);
  });

  it('records progress AFTER a job, so a crash re-runs only the unfinished job', async () => {
    // A job that throws must leave progress at the PRIOR job (not the failed one).
    const ranJobs: ConsolidationJob[] = [];
    let progress: string | null = null;
    const deps: ConsolidationDeps = {
      loadProgress: async () => progress,
      saveProgress: async (_u, _n, job) => {
        progress = job;
      },
      isQuietDay: async () => false,
      runJob: async (job) => {
        if (job === 'J3') throw new Error('crash during J3');
        ranJobs.push(job);
        return {};
      },
      recordRun: async () => {},
    };
    await expect(
      runConsolidationForUserNight(deps, { userId: 'u', night: NIGHT, now: NOW }),
    ).rejects.toThrow('crash during J3');
    expect(ranJobs).toEqual(['J1', 'J2']);
    expect(progress).toBe('J2'); // J3 never recorded → a resume re-runs J3, not J1/J2
  });
});

/**
 * Run-audit ledger (#309, §13.2 exit criterion 3). The orchestrator writes exactly
 * ONE {@link ConsolidationRunAudit} per terminal path (quiet / complete / caught
 * error), aggregating each job's counts, so "zero data-loss over 14 nights" is a
 * checked number. Hermetic — injected deps, frozen `now`, no DB.
 */
describe('runConsolidationForUserNight — run audit (#309)', () => {
  // AC4: a clean set produces a `complete` audit with aggregated counts, no incident.
  it('records a single complete run with aggregated per-job counts and no incident', async () => {
    const h = harness(null);
    await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(h.audits).toHaveLength(1);
    const audit = h.audits[0]!;
    expect(audit.outcome).toBe('complete');
    expect(audit.incident).toBe(false);
    expect(audit.error).toBeNull();
    expect(audit.resumedFrom).toBeNull(); // fresh night
    expect(audit.now).toBe(NOW); // injected clock, never wall-clock (M10)
    // Every job that ran contributed its tally, keyed by job.
    expect(Object.keys(audit.counts)).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
    expect(audit.counts.J3).toEqual({ ran: 1, J3count: 2 });
  });

  // AC2 / AC4: a thrown job produces an incident-flagged `error` audit AND re-throws.
  it('records an incident-flagged error run and re-throws when a job throws', async () => {
    const audits: ConsolidationRunAudit[] = [];
    let progress: string | null = null;
    const deps: ConsolidationDeps = {
      loadProgress: async () => progress,
      saveProgress: async (_u, _n, job) => {
        progress = job;
      },
      isQuietDay: async () => false,
      runJob: async (job) => {
        if (job === 'J4') throw new Error('boom in J4');
        return { ran: 1 };
      },
      recordRun: async (audit) => {
        audits.push(audit);
      },
    };
    await expect(
      runConsolidationForUserNight(deps, { userId: 'u', night: NIGHT, now: NOW }),
    ).rejects.toThrow('boom in J4'); // re-thrown → pg-boss retry semantics preserved
    expect(audits).toHaveLength(1);
    const audit = audits[0]!;
    expect(audit.outcome).toBe('error');
    expect(audit.incident).toBe(true);
    expect(audit.error).toBe('boom in J4');
    // Counts captured up to the failure (J1–J3), not the failed job.
    expect(Object.keys(audit.counts)).toEqual(['J1', 'J2', 'J3']);
  });

  // AC2: a quiet day records a DISTINCT `quiet` outcome (not a silent gap), no incident.
  it('records a quiet outcome on a quiet-day short-circuit', async () => {
    const h = harness(null, /* quiet */ true);
    await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(h.audits).toHaveLength(1);
    const audit = h.audits[0]!;
    expect(audit.outcome).toBe('quiet');
    expect(audit.incident).toBe(false);
    expect(audit.counts).toEqual({});
  });

  // A resume records the job it resumed FROM (the audit's resume evidence).
  it('records resumedFrom = the last completed job when resuming', async () => {
    const h = harness('J2'); // crashed after J2
    await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    const audit = h.audits[0]!;
    expect(audit.outcome).toBe('complete');
    expect(audit.resumedFrom).toBe('J2');
    expect(Object.keys(audit.counts)).toEqual(['J3', 'J4', 'J5', 'J6']); // only jobs this run did
  });

  // An already-complete night is a no-op — it writes NO new audit row.
  it('writes no audit row for an already-complete night', async () => {
    const h = harness(NIGHT_COMPLETE);
    await runConsolidationForUserNight(h.deps, { userId: 'u', night: NIGHT, now: NOW });
    expect(h.audits).toEqual([]);
  });
});

describe('per-user local-time scheduling', () => {
  it('nightKey is the user-local calendar date (YYYY-MM-DD)', () => {
    // 2026-07-06T02:00Z is still 2026-07-05 in Los Angeles (UTC-7 in July).
    expect(nightKey(new Date('2026-07-06T02:00:00Z'), 'America/Los_Angeles')).toBe('2026-07-05');
    expect(nightKey(new Date('2026-07-06T02:00:00Z'), 'UTC')).toBe('2026-07-06');
  });

  it('localHour applies the tz offset (incl. DST)', () => {
    // 10:00Z → 03:00 in Los Angeles (UTC-7, July DST).
    expect(localHour(new Date('2026-07-06T10:00:00Z'), 'America/Los_Angeles')).toBe(3);
    expect(localHour(new Date('2026-07-06T10:00:00Z'), 'UTC')).toBe(10);
  });

  it('isConsolidationHour is true only at the scheduled local hour', () => {
    const at3LA = new Date('2026-07-06T10:00:00Z'); // 03:00 LA
    expect(isConsolidationHour(at3LA, 'America/Los_Angeles', 3)).toBe(true);
    expect(isConsolidationHour(at3LA, 'UTC', 3)).toBe(false); // 10:00 UTC
    expect(isConsolidationHour(at3LA, 'UTC', 10)).toBe(true);
  });
});
