import { TIERS } from '@thebrain/types';

/**
 * Phase-1 exit-gate telemetry (§13.2, feeds #204). Pure math over already-fetched
 * aggregates so every derivation is unit-testable with a frozen `now` (M10) and
 * zero DB. The service (`getStats`) fetches the raw counts through the repository
 * and hands them here; nothing in this file touches Postgres or the clock.
 *
 * Not every §13.2 criterion is machine-derivable from what the system records
 * today — we expose exactly what IS computable and label the rest honestly rather
 * than fabricate a number:
 *   - `pctWarmOrCooler`   — DERIVED from the tier histogram (>70% target).
 *   - `dismissalRate30d`  — DERIVED as dismissed / delivered over a 30-day window
 *                           (<20% target). The §13.2 "engaged/snoozed" split and
 *                           per-class (INTERRUPT/TIMELY/DIGEST) breakdown are NOT
 *                           recorded on `notifications` yet, so we compute the
 *                           dismissed-over-delivered ratio that IS available.
 *   - `insightsSurfacedLast7d` — DERIVED count of delivered `trigger='insight'`
 *                           notifications in the trailing 7 days. This is the
 *                           denominator for "≥1 useful surfacing/week"; the
 *                           "glad it told me" RATING is a separate affordance the
 *                           system does not capture yet (see `caveats`).
 *   - `consolidationStreakNights` — DERIVED consecutive completed nights up to the
 *                           most recent completed night (14-night target).
 */

/** §13.2 targets, kept next to the math they judge (thresholds, not tuning knobs). */
export const EXIT_GATE_TARGETS = {
  /** > 70% of the corpus demoted to WARM or cooler. */
  pctWarmOrCooler: 70,
  /** Notification dismissal rate < 20%. */
  dismissalRate30d: 20,
  /** Nightly consolidation unattended for 14 nights. */
  consolidationStreakNights: 14,
  /** At least one useful proactive surfacing per week. */
  insightsSurfacedLast7d: 1,
} as const;

/**
 * Percentage of the corpus in WARM or a cooler tier (warm/cool/cold/frozen) —
 * i.e. everything that has demoted OUT of HOT. Rounded to one decimal. Returns 0
 * for an empty corpus (no memories → nothing demoted).
 */
export function pctWarmOrCooler(memoriesByTier: Record<string, number>): number {
  let total = 0;
  let warmOrCooler = 0;
  for (const tier of TIERS) {
    const n = memoriesByTier[tier] ?? 0;
    total += n;
    if (tier !== 'hot') warmOrCooler += n;
  }
  if (total === 0) return 0;
  return Math.round((warmOrCooler / total) * 1000) / 10;
}

/**
 * Notification dismissal rate over a window: dismissed / delivered, as a
 * percentage rounded to one decimal. `delivered` is the denominator (only
 * delivered notifications can be dismissed); a window with no deliveries yields
 * `null` (undefined, not "0% dismissed") so the gate panel can show "n/a" rather
 * than a misleading pass.
 */
export function dismissalRate(delivered: number, dismissed: number): number | null {
  if (delivered <= 0) return null;
  return Math.round((dismissed / delivered) * 1000) / 10;
}

/**
 * Longest run of consecutive completed consolidation nights ending at the most
 * recent completed night. Input is the set of user-LOCAL calendar dates
 * (`YYYY-MM-DD`) that reached the `'complete'` sentinel — quiet-day short-circuits
 * count as completed (ADR-0008). Order-independent; deduped; walks back one
 * calendar day at a time from the latest completed night. Returns 0 when nothing
 * has completed.
 */
export function consecutiveNightStreak(completedNights: readonly string[]): number {
  const set = new Set(completedNights);
  if (set.size === 0) return 0;
  // The most recent completed night anchors the streak (lexicographic max works
  // for zero-padded YYYY-MM-DD).
  let anchor = '';
  for (const night of set) {
    if (night > anchor) anchor = night;
  }
  let streak = 0;
  let cursor = anchor;
  while (set.has(cursor)) {
    streak += 1;
    cursor = previousDay(cursor);
  }
  return streak;
}

/** The calendar day before a `YYYY-MM-DD` date, as `YYYY-MM-DD` (UTC-safe). */
function previousDay(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

/** The shape returned under `stats.exitGate`. */
export interface ExitGateStats {
  /** % of corpus in WARM or cooler (>70% target). */
  pctWarmOrCooler: number;
  /** Dismissed / delivered over the trailing 30 days as a % (<20% target); null if nothing delivered. */
  dismissalRate30d: number | null;
  /** Consecutive completed consolidation nights up to the latest (14-night target). */
  consolidationStreakNights: number;
  /** Delivered `insight`-triggered notifications in the trailing 7 days (≥1/week target). */
  insightsSurfacedLast7d: number;
  /** The §13.2 thresholds each metric is judged against, so the UI needn't hardcode them. */
  targets: typeof EXIT_GATE_TARGETS;
  /** Honest notes on the §13.2 criteria that are NOT machine-derivable from current data. */
  caveats: string[];
}

/** Raw aggregates the service fetches and feeds into the pure derivations above. */
export interface ExitGateInputs {
  memoriesByTier: Record<string, number>;
  notificationsDelivered30d: number;
  notificationsDismissed30d: number;
  insightsSurfacedLast7d: number;
  completedConsolidationNights: readonly string[];
}

/** §13.2 criteria that current instrumentation cannot measure — surfaced, not faked. */
const EXIT_GATE_CAVEATS: readonly string[] = [
  'dismissalRate30d is dismissed/delivered; the §13.2 engaged/snoozed split and per-class (INTERRUPT/TIMELY/DIGEST) breakdown are not recorded on notifications yet.',
  'The "glad it told me" rating on a proactive surfacing is not captured yet — insightsSurfacedLast7d is the count fired, not the count rated useful.',
  'Graph-walk-vs-vector recall quality and HOT sub-200ms latency are eval/perf criteria, measured outside /admin/stats.',
];

/** Assemble the exit-gate block from raw aggregates. Pure; no DB, no clock. */
export function buildExitGateStats(inputs: ExitGateInputs): ExitGateStats {
  return {
    pctWarmOrCooler: pctWarmOrCooler(inputs.memoriesByTier),
    dismissalRate30d: dismissalRate(inputs.notificationsDelivered30d, inputs.notificationsDismissed30d),
    consolidationStreakNights: consecutiveNightStreak(inputs.completedConsolidationNights),
    insightsSurfacedLast7d: inputs.insightsSurfacedLast7d,
    targets: EXIT_GATE_TARGETS,
    caveats: [...EXIT_GATE_CAVEATS],
  };
}
