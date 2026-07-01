/**
 * Quiet-hours / circadian core (#116, ADR-0004). Pure and clock-injectable:
 * given an absolute instant (`now`) and the user's IANA timezone, decide whether
 * local time falls inside the overnight quiet window, and compute the next
 * instant the window ENDS (so a held notification can be re-deferred to exactly
 * then via the pg-boss delayed-job mechanism).
 *
 * Per ADR-0004: default window `22:00–08:00` local; non-INTERRUPT notifications
 * are held during quiet hours and re-evaluated at window end. This module owns
 * only the tz-aware time math — the gate that acts on it lives in `delivery.ts`.
 *
 * No new dependency: local time is derived from `Intl.DateTimeFormat` with the
 * `timeZone` option, which already knows the IANA tz database (incl. current DST
 * offset). DST edge-perfection at the exact transition instant is NOT required
 * at this phase (noted in `nextWindowEnd`).
 */

/** The overnight quiet window, in LOCAL hours. `start > end` ⇒ it wraps midnight. */
export interface QuietWindow {
  /** Local hour the window opens (inclusive), e.g. 22. */
  startHour: number;
  /** Local hour the window closes (exclusive), e.g. 8. */
  endHour: number;
}

/** ADR-0004 default: 22:00–08:00 local. */
export const DEFAULT_QUIET_WINDOW: QuietWindow = { startHour: 22, endHour: 8 };

/**
 * The local wall-clock fields of `now` in `tz`, as numbers. Uses
 * `Intl.DateTimeFormat` (en-US, 24h) so we read the tz's CURRENT offset (DST
 * included) without any dependency or manual offset table.
 */
function localParts(now: Date, tz: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  // `hour12: false` can render midnight as "24" in some engines — normalise to 0.
  const hour = get('hour') % 24;
  return { year: get('year'), month: get('month'), day: get('day'), hour, minute: get('minute') };
}

/**
 * Is the LOCAL time in `tz` inside the overnight quiet window? Handles the
 * midnight wrap: for the default 22→8 window, quiet means hour ≥ 22 OR hour < 8.
 * A non-wrapping window (start < end) is the plain `start ≤ hour < end`.
 */
export function isQuietHours(
  now: Date,
  tz: string,
  window: QuietWindow = DEFAULT_QUIET_WINDOW,
): boolean {
  const { hour } = localParts(now, tz);
  const { startHour, endHour } = window;
  if (startHour === endHour) return false; // empty / all-day is out of scope
  if (startHour < endHour) {
    // Same-day window, e.g. 1→5.
    return hour >= startHour && hour < endHour;
  }
  // Overnight wrap, e.g. 22→8.
  return hour >= startHour || hour < endHour;
}

/**
 * The next absolute instant at which local time in `tz` reaches `endHour:00:00`
 * — i.e. when the quiet window closes and a held notification should be released.
 *
 * Cases (default endHour = 8):
 *   - local 03:00 → window end is 08:00 the SAME local day.
 *   - local 23:30 → local time is already past 08:00 today, so the next 08:00 is
 *     TOMORROW's local day.
 *   - local 12:00 (not quiet) → still returns the next 08:00 (tomorrow), which is
 *     harmless: the gate only calls this when it decides to hold.
 *
 * We build the target from the tz's LOCAL calendar day, then convert that local
 * wall-clock time back to a UTC instant using the tz's offset AT `now`. That
 * offset can differ from the offset at the target instant across a DST boundary;
 * we accept up to a ±1h skew at the DST transition as an approximation for this
 * phase (ADR-0004 does not require edge-perfection here).
 */
export function nextWindowEnd(now: Date, tz: string, endHour = 8): Date {
  const { year, month, day, hour } = localParts(now, tz);

  // The tz offset (minutes to ADD to UTC to get local) at `now`.
  const offsetMinutes = tzOffsetMinutes(now, tz);

  // Choose the local day the next `endHour` falls on: today if we're still
  // before it locally, otherwise tomorrow.
  let targetDay = day;
  let targetMonth = month;
  let targetYear = year;
  if (hour >= endHour) {
    // Advance one local calendar day; Date's UTC arithmetic handles month/year
    // rollover — we use it here purely as a calendar calculator.
    const rolled = new Date(Date.UTC(year, month - 1, day + 1));
    targetYear = rolled.getUTCFullYear();
    targetMonth = rolled.getUTCMonth() + 1;
    targetDay = rolled.getUTCDate();
  }

  // Local wall-clock `endHour:00` on the target day, expressed as if UTC…
  const asUtc = Date.UTC(targetYear, targetMonth - 1, targetDay, endHour, 0, 0);
  // …then shift by the tz offset to get the true UTC instant of that local time.
  return new Date(asUtc - offsetMinutes * 60_000);
}

/**
 * The next absolute instant at which local time in `tz` reaches
 * `hour:minute:00` — the morning DIGEST slot (default 08:30 local, ADR-0004) at
 * which coalesced overflow (#117 → #118) is delivered as one ping.
 *
 * Sibling of {@link nextWindowEnd}, generalised to a minute (08:00 → 08:30) and
 * decided by the local minute-of-day, not just the hour:
 *   - local 07:00 → the slot is 08:30 the SAME local day.
 *   - local 08:15 → still before 08:30, so SAME local day.
 *   - local 08:30 → already at/after the slot, so the NEXT local day.
 *   - local 12:00 → past the slot, so the NEXT local day.
 *
 * Same tz technique as `nextWindowEnd`: build the target from the tz's LOCAL
 * calendar day, then convert that local wall-clock time back to a UTC instant
 * using the tz offset AT `now`. That offset can differ from the offset at the
 * target instant across a DST boundary; we accept up to ±1h skew at the DST
 * transition as an approximation for this phase (same as `nextWindowEnd`).
 */
export function nextMorningSlot(now: Date, tz: string, hour = 8, minute = 30): Date {
  const { year, month, day, hour: nowHour, minute: nowMinute } = localParts(now, tz);
  const offsetMinutes = tzOffsetMinutes(now, tz);

  // Compare minute-of-day so 08:15 stays same-day but 08:30 rolls over.
  const slotMinuteOfDay = hour * 60 + minute;
  const nowMinuteOfDay = nowHour * 60 + nowMinute;

  let targetDay = day;
  let targetMonth = month;
  let targetYear = year;
  if (nowMinuteOfDay >= slotMinuteOfDay) {
    // Advance one local calendar day; Date's UTC arithmetic handles month/year
    // rollover — used here purely as a calendar calculator (as in nextWindowEnd).
    const rolled = new Date(Date.UTC(year, month - 1, day + 1));
    targetYear = rolled.getUTCFullYear();
    targetMonth = rolled.getUTCMonth() + 1;
    targetDay = rolled.getUTCDate();
  }

  const asUtc = Date.UTC(targetYear, targetMonth - 1, targetDay, hour, minute, 0);
  return new Date(asUtc - offsetMinutes * 60_000);
}

/**
 * The user's LOCAL calendar date (`YYYY-MM-DD`) at `now` in `tz`. Used to key the
 * idempotent digest delivery (`digest:{userId}:{localDate}`, #114) and the
 * per-user flush job so a re-fired flush for the same morning never double-sends.
 */
export function localDate(now: Date, tz: string): string {
  const { year, month, day } = localParts(now, tz);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * The timezone offset for `tz` at `now`, in minutes to ADD to UTC to reach local
 * (e.g. America/New_York in July → -240). Derived by diffing the local
 * wall-clock read of `now` against `now` itself.
 */
function tzOffsetMinutes(now: Date, tz: string): number {
  const { year, month, day, hour, minute } = localParts(now, tz);
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  // Floor `now` to the minute so its seconds/ms don't leak into the offset.
  const nowMinuteFloor = Math.floor(now.getTime() / 60_000) * 60_000;
  return Math.round((localAsUtc - nowMinuteFloor) / 60_000);
}
