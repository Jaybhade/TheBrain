/**
 * Recall TEMPORAL (δ) doorway — deterministic NL date-range parser (#249, §05.3,
 * ADR-0007). Turns the common temporal cues in a query ("yesterday", "last week",
 * "in June", "3 days ago", "today") into an absolute `[from, to]` window so the
 * planner's temporal doorway ({@link searchByTimeRange}) can bound its B-tree scan.
 *
 * DETERMINISTIC and OFFLINE by design: no LLM, no embedding, no network — a small
 * ordered set of regex cues over a lower-cased query. Like the query planner and
 * seed-entity derivation, this is the CHEAP doorway (§05.3): pure regex + calendar
 * math. A query with no recognised cue returns `null`, and the caller degrades to
 * today's vector+keyword behaviour (skips the doorway).
 *
 * TIME IS INJECTED (invariant §2.6): `now` and the user's IANA `timeZone` are
 * parameters — the parser NEVER reads the wall clock, so a frozen `now` in a test
 * is fully reproducible across DST boundaries. The tz technique mirrors
 * `notifications/quiet-hours.ts`: read the local calendar fields of `now` via
 * `Intl.DateTimeFormat`, do the calendar arithmetic in that local frame, then
 * shift the local wall-clock bounds back to UTC instants using the tz offset AT
 * `now`. We accept up to ±1h skew at a DST transition as an approximation for this
 * phase (the same trade-off quiet-hours makes).
 */

/** An absolute, inclusive-both-ends time window the temporal doorway scans. */
export interface DateRange {
  from: Date;
  to: Date;
}

/** The local wall-clock calendar fields of `now` in `tz` (mirrors quiet-hours). */
function localParts(now: Date, tz: string): {
  year: number;
  month: number;
  day: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: get('year'), month: get('month'), day: get('day') };
}

/**
 * The tz offset (minutes to ADD to UTC to reach local) at `now` — same technique
 * as quiet-hours: diff the local wall-clock read of `now` against `now` itself.
 */
function tzOffsetMinutes(now: Date, tz: string): number {
  const fullParts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (type: string): number => Number(fullParts.find((p) => p.type === type)?.value ?? '0');
  const hour = get('hour') % 24; // some engines render midnight as "24".
  const localAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), 0);
  const nowMinuteFloor = Math.floor(now.getTime() / 60_000) * 60_000;
  return Math.round((localAsUtc - nowMinuteFloor) / 60_000);
}

/**
 * Convert a LOCAL calendar day span `[startDay, endDay]` (both `{year,month,day}`
 * in `tz`) into an absolute UTC window covering local 00:00:00.000 of `startDay`
 * through local 23:59:59.999 of `endDay`. The offset used is the one at `now`
 * (documented DST approximation above).
 */
function localSpanToUtc(
  start: { year: number; month: number; day: number },
  end: { year: number; month: number; day: number },
  offsetMinutes: number,
): DateRange {
  const offsetMs = offsetMinutes * 60_000;
  const fromLocalUtc = Date.UTC(start.year, start.month - 1, start.day, 0, 0, 0, 0);
  const toLocalUtc = Date.UTC(end.year, end.month - 1, end.day, 23, 59, 59, 999);
  return { from: new Date(fromLocalUtc - offsetMs), to: new Date(toLocalUtc - offsetMs) };
}

/** Add `days` to a local calendar day (uses Date's UTC math purely as a calendar). */
function addDays(
  day: { year: number; month: number; day: number },
  days: number,
): { year: number; month: number; day: number } {
  const rolled = new Date(Date.UTC(day.year, day.month - 1, day.day + days));
  return { year: rolled.getUTCFullYear(), month: rolled.getUTCMonth() + 1, day: rolled.getUTCDate() };
}

/** English month names → 1-based month number, for "in June" / "in january" cues. */
const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

/**
 * Parse the common NL temporal cues in `query` into an absolute `[from, to]`
 * window, or `null` when no cue matches (the caller then skips the doorway).
 *
 * Cues, in the order they are tried (first match wins):
 *   - "today"                       → local today, 00:00 → 23:59.
 *   - "yesterday"                   → local yesterday, full day.
 *   - "last week"                   → the 7 local days ending yesterday.
 *   - "last month"                  → the previous local calendar month.
 *   - "last year"                   → the previous local calendar year.
 *   - "N days/weeks/months ago"     → that single local day / that week / that month.
 *   - "in <month>" / "in <month> YYYY" → that whole calendar month (year = the given
 *                                     year, else the most recent past occurrence,
 *                                     i.e. this year if the month has already
 *                                     started/passed, otherwise last year).
 *
 * Pure `(query, now, timeZone)` — no wall-clock read (invariant §2.6). `timeZone`
 * defaults to UTC so callers without tz plumbing get stable, sensible windows.
 */
export function parseDateRange(query: string, now: Date, timeZone = 'UTC'): DateRange | null {
  const q = query.toLowerCase();
  const today = localParts(now, timeZone);
  const offset = tzOffsetMinutes(now, timeZone);

  // "today" / "tonight" — the current local day.
  if (/\b(today|tonight)\b/.test(q)) {
    return localSpanToUtc(today, today, offset);
  }

  // "yesterday" — the local day before today.
  if (/\byesterday\b/.test(q)) {
    const y = addDays(today, -1);
    return localSpanToUtc(y, y, offset);
  }

  // "N days/weeks/months/years ago" — the single day / week / month / year that
  // far back (checked before the bare "last …" cues so "3 days ago" isn't eaten).
  const agoMatch = q.match(/\b(\d+)\s+(day|days|week|weeks|month|months|year|years)\s+ago\b/);
  if (agoMatch) {
    const n = Number(agoMatch[1]);
    const unit = agoMatch[2]!;
    if (unit.startsWith('day')) {
      const d = addDays(today, -n);
      return localSpanToUtc(d, d, offset);
    }
    if (unit.startsWith('week')) {
      // The 7-day window ending on the day n weeks ago.
      const end = addDays(today, -n * 7);
      const start = addDays(end, -6);
      return localSpanToUtc(start, end, offset);
    }
    if (unit.startsWith('month')) {
      const target = new Date(Date.UTC(today.year, today.month - 1 - n, 1));
      const y = target.getUTCFullYear();
      const m = target.getUTCMonth() + 1;
      return monthSpan(y, m, offset);
    }
    // years
    const y = today.year - n;
    return localSpanToUtc({ year: y, month: 1, day: 1 }, { year: y, month: 12, day: 31 }, offset);
  }

  // "last week" — the 7 local days ending yesterday.
  if (/\blast week\b/.test(q)) {
    const end = addDays(today, -1);
    const start = addDays(end, -6);
    return localSpanToUtc(start, end, offset);
  }

  // "last month" — the previous local calendar month.
  if (/\blast month\b/.test(q)) {
    const target = new Date(Date.UTC(today.year, today.month - 1 - 1, 1));
    return monthSpan(target.getUTCFullYear(), target.getUTCMonth() + 1, offset);
  }

  // "last year" — the previous local calendar year.
  if (/\blast year\b/.test(q)) {
    const y = today.year - 1;
    return localSpanToUtc({ year: y, month: 1, day: 1 }, { year: y, month: 12, day: 31 }, offset);
  }

  // "this week" — the 7 local days ending today.
  if (/\bthis week\b/.test(q)) {
    const start = addDays(today, -6);
    return localSpanToUtc(start, today, offset);
  }

  // "this month" — the current local calendar month up to today.
  if (/\bthis month\b/.test(q)) {
    return monthSpan(today.year, today.month, offset);
  }

  // "in <month>" (optionally "in <month> YYYY") — that whole calendar month.
  const monthMatch = q.match(
    /\bin\s+(january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+(\d{4}))?\b/,
  );
  if (monthMatch) {
    const m = MONTHS[monthMatch[1]!]!;
    let y: number;
    if (monthMatch[2]) {
      y = Number(monthMatch[2]);
    } else {
      // Most recent past/current occurrence: this year if that month has already
      // begun (m <= current month), else last year.
      y = m <= today.month ? today.year : today.year - 1;
    }
    return monthSpan(y, m, offset);
  }

  return null;
}

/** The full local calendar month `[y-m-01 00:00, y-m-last 23:59]` as a UTC window. */
function monthSpan(year: number, month: number, offsetMinutes: number): DateRange {
  // Day 0 of the NEXT month = the last day of THIS month (Date UTC calendar math).
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return localSpanToUtc({ year, month, day: 1 }, { year, month, day: lastDay }, offsetMinutes);
}
