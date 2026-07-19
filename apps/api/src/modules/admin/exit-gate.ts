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
 *                           (<20% target), plus `dismissalByClass` — the same
 *                           ratio split per triage class (INTERRUPT/TIMELY/DIGEST,
 *                           #298) so a single noisy class is diagnosable — and an
 *                           `outcomeBreakdown` splitting delivered notifications by
 *                           outcome type (dismissed/engaged/glad/not-useful/snoozed
 *                           — the last a §07.7 re-defer, excluded from the rate).
 *   - `insightsSurfacedLast7d` — DERIVED count of delivered `trigger='insight'`
 *                           notifications in the trailing 7 days: the DENOMINATOR
 *                           for "≥1 useful surfacing/week".
 *   - `gladRatedLast7d`   — DERIVED count of surfacings the user rated "glad it
 *                           told me" (`feedback_outcome='glad'`, #258) in the
 *                           trailing 7 days (#299): the DIRECT §13.2 "≥1 useful
 *                           surfacing/week" signal, not a fired-count proxy.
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
  /** §13.2: HOT recall sub-200ms. */
  hotRecallLatencyMs: 200,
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

/** The triage classes that can be DELIVERED (SILENT is dropped, so never delivered). */
const DELIVERABLE_CLASSES = ['INTERRUPT', 'TIMELY', 'DIGEST'] as const;

/** Per-triage-class delivered/dismissed counts feeding {@link dismissalRateByClass}. */
export interface PerClassOutcome {
  triageClass: string | null;
  delivered: number;
  dismissed: number;
}

/**
 * Notification dismissal rate split per triage class (§13.2, #298): the same
 * dismissed/delivered ratio as {@link dismissalRate}, keyed by class, so a single
 * noisy class is findable before it drags the whole proactive layer into a mute.
 * Every deliverable class (INTERRUPT/TIMELY/DIGEST) is ALWAYS present — `null`
 * when it had no deliveries in the window (n/a, not a misleading 0%). A pre-#297
 * unclassified row (`triageClass` null) is bucketed under `UNCLASSIFIED` so its
 * outcomes are surfaced, never silently dropped. Pure; no DB, no clock.
 *
 * The rate numerator is `dismissed` (the swipe-dismiss, `dismissed_at`) ONLY —
 * exactly as the overall rate — so a `feedback_outcome='not-useful'` rating on the
 * same row is NOT double-counted here (it lives in the outcome breakdown instead).
 */
export function dismissalRateByClass(
  perClass: readonly PerClassOutcome[],
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const cls of DELIVERABLE_CLASSES) out[cls] = null;
  for (const row of perClass) {
    const key = row.triageClass ?? 'UNCLASSIFIED';
    out[key] = dismissalRate(row.delivered, row.dismissed);
  }
  return out;
}

/**
 * The delivered-notification outcome split (§13.2, #298). `dismissed` is the
 * swipe-dismiss count (the dismissal-rate numerator); `engaged`/`glad`/`notUseful`
 * are `feedback_outcome` ratings (independent signals — a swiped row may also be
 * rated, so these can overlap `dismissed` and are NOT summed into the rate).
 * `snoozed` counts "remind me later" re-defers (§07.7, #300) — excluded from the
 * dismissal rate, so a re-defer never reads as a rejection.
 */
export interface OutcomeBreakdown {
  delivered: number;
  dismissed: number;
  engaged: number;
  glad: number;
  notUseful: number;
  snoozed: number;
}

/** Fold a `feedback_outcome` tally into named buckets (#298/#300); null/unknown ignored. */
function tallyOutcomes(
  rows: readonly { outcome: string | null; count: number }[],
): { engaged: number; glad: number; notUseful: number; snoozed: number } {
  const t = { engaged: 0, glad: 0, notUseful: 0, snoozed: 0 };
  for (const { outcome, count } of rows) {
    if (outcome === 'engaged') t.engaged = count;
    else if (outcome === 'glad') t.glad = count;
    else if (outcome === 'not-useful') t.notUseful = count;
    else if (outcome === 'snoozed') t.snoozed = count;
  }
  return t;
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
  /** The same rate split per triage class (#298): class → % (null when that class had no deliveries). */
  dismissalByClass: Record<string, number | null>;
  /** Delivered notifications split by outcome type (#298), incl. a forward-compat `snoozed` bucket. */
  outcomeBreakdown: OutcomeBreakdown;
  /** Consecutive completed consolidation nights up to the latest (14-night target). */
  consolidationStreakNights: number;
  /** Consolidation run-audit incidents (a caught job error, sticky) over the trailing 14 nights (#309): the "zero data-loss" half of §13.2 crit 3, 0 is the target. */
  consolidationIncidents14d: number;
  /** Delivered `insight`-triggered notifications in the trailing 7 days (the fired-count denominator). */
  insightsSurfacedLast7d: number;
  /** Surfacings rated "glad it told me" in the trailing 7 days (#299): the direct ≥1/week signal. */
  gladRatedLast7d: number;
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
  /** Per-class delivered/dismissed over the SAME 30-day window (#298). */
  notificationOutcomesByClass: readonly PerClassOutcome[];
  /** Feedback-rating tally over delivered-in-window notifications (#298). */
  notificationOutcomeTally: readonly { outcome: string | null; count: number }[];
  insightsSurfacedLast7d: number;
  /** Count of `glad`-rated surfacings in the trailing 7 days (#299). */
  gladRatedLast7d: number;
  completedConsolidationNights: readonly string[];
  /** Count of consolidation-run incidents in the trailing 14 nights (#309), windowed by `now` in the service. */
  consolidationIncidents14d: number;
}

/** §13.2 criteria that current instrumentation cannot measure — surfaced, not faked. */
const EXIT_GATE_CAVEATS: readonly string[] = [
  // HOT sub-200ms latency is now MEASURED (`recallLatency`, #308); only graph-walk
  // recall quality remains an eval criterion measured outside /admin/stats.
  'Graph-walk-vs-vector recall quality is an eval criterion, measured outside /admin/stats (the #257 CI regression gate).',
];

/** Assemble the exit-gate block from raw aggregates. Pure; no DB, no clock. */
export function buildExitGateStats(inputs: ExitGateInputs): ExitGateStats {
  const tally = tallyOutcomes(inputs.notificationOutcomeTally);
  return {
    pctWarmOrCooler: pctWarmOrCooler(inputs.memoriesByTier),
    dismissalRate30d: dismissalRate(inputs.notificationsDelivered30d, inputs.notificationsDismissed30d),
    dismissalByClass: dismissalRateByClass(inputs.notificationOutcomesByClass),
    outcomeBreakdown: {
      delivered: inputs.notificationsDelivered30d,
      dismissed: inputs.notificationsDismissed30d,
      engaged: tally.engaged,
      glad: tally.glad,
      notUseful: tally.notUseful,
      // Snoozed re-defers (§07.7, #300) — a neutral/positive outcome, counted here
      // but EXCLUDED from `dismissalRate30d` (which counts `dismissed_at` only), so
      // a "remind me later" never inflates the <20% dismissal gate.
      snoozed: tally.snoozed,
    },
    consolidationStreakNights: consecutiveNightStreak(inputs.completedConsolidationNights),
    // The "zero data-loss incidents" half of §13.2 crit 3 (#309): the streak proves
    // "ran 14 nights"; THIS proves "with zero incidents". Windowed in the service.
    consolidationIncidents14d: inputs.consolidationIncidents14d,
    insightsSurfacedLast7d: inputs.insightsSurfacedLast7d,
    gladRatedLast7d: inputs.gladRatedLast7d,
    targets: EXIT_GATE_TARGETS,
    caveats: [...EXIT_GATE_CAVEATS],
  };
}
