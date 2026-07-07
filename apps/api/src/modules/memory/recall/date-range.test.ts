import { describe, expect, it } from 'vitest';
import { parseDateRange } from './date-range.js';

/**
 * Hermetic tests for the TEMPORAL (δ) doorway's NL date-range parser (#249,
 * §05.3). Every case pins a FROZEN `now` (invariant §2.6 / M10) — the parser
 * never reads the wall clock, so results are fully reproducible, including across
 * a DST boundary.
 */

// A fixed reference instant: Tuesday 2026-07-07, noon UTC.
const NOW = new Date('2026-07-07T12:00:00.000Z');

/** Assert a UTC-tz range spans local `[fromISO, toISO]` exactly. */
function expectRange(range: { from: Date; to: Date } | null, fromISO: string, toISO: string): void {
  expect(range).not.toBeNull();
  expect(range!.from.toISOString()).toBe(fromISO);
  expect(range!.to.toISOString()).toBe(toISO);
}

describe('parseDateRange (UTC)', () => {
  it('returns null when the query carries no temporal cue', () => {
    expect(parseDateRange("what is priya's phone number", NOW)).toBeNull();
    expect(parseDateRange('tell me about the project', NOW)).toBeNull();
  });

  it('parses "today" as the current calendar day', () => {
    expectRange(parseDateRange('what did i capture today', NOW), '2026-07-07T00:00:00.000Z', '2026-07-07T23:59:59.999Z');
  });

  it('parses "yesterday" as the prior calendar day', () => {
    expectRange(parseDateRange('what did i do yesterday', NOW), '2026-07-06T00:00:00.000Z', '2026-07-06T23:59:59.999Z');
  });

  it('parses "last week" as the 7 days ending yesterday', () => {
    // Yesterday = 07-06; the 7-day window is 06-30 .. 07-06.
    expectRange(parseDateRange('what did i do last week', NOW), '2026-06-30T00:00:00.000Z', '2026-07-06T23:59:59.999Z');
  });

  it('parses "last month" as the previous calendar month', () => {
    expectRange(parseDateRange('what happened last month', NOW), '2026-06-01T00:00:00.000Z', '2026-06-30T23:59:59.999Z');
  });

  it('parses "last year" as the previous calendar year', () => {
    expectRange(parseDateRange('anything from last year', NOW), '2025-01-01T00:00:00.000Z', '2025-12-31T23:59:59.999Z');
  });

  it('parses "N days ago" as that single day', () => {
    // 3 days before 07-07 = 07-04.
    expectRange(parseDateRange('what did i note 3 days ago', NOW), '2026-07-04T00:00:00.000Z', '2026-07-04T23:59:59.999Z');
  });

  it('parses "N weeks ago" as the week ending that day', () => {
    // 2 weeks before 07-07 = 06-23; the week is 06-17 .. 06-23.
    expectRange(parseDateRange('what did i do 2 weeks ago', NOW), '2026-06-17T00:00:00.000Z', '2026-06-23T23:59:59.999Z');
  });

  it('parses "N months ago" as that calendar month', () => {
    // 2 months before July = May.
    expectRange(parseDateRange('what happened 2 months ago', NOW), '2026-05-01T00:00:00.000Z', '2026-05-31T23:59:59.999Z');
  });

  it('parses "in <month>" as that whole month, most-recent past occurrence', () => {
    // June has already passed this year (now = July) → June 2026.
    expectRange(parseDateRange('what did i do in june', NOW), '2026-06-01T00:00:00.000Z', '2026-06-30T23:59:59.999Z');
    // December has NOT started yet this year → December 2025.
    expectRange(parseDateRange('what did i do in december', NOW), '2025-12-01T00:00:00.000Z', '2025-12-31T23:59:59.999Z');
  });

  it('parses "in <month> YYYY" with an explicit year', () => {
    expectRange(parseDateRange('notes in january 2024', NOW), '2024-01-01T00:00:00.000Z', '2024-01-31T23:59:59.999Z');
  });

  it('prefers "N days ago" over a bare "last" cue in the same query', () => {
    // Should read "5 days ago" (07-02), not fall through to any last-* branch.
    expectRange(parseDateRange('what did i do 5 days ago last time', NOW), '2026-07-02T00:00:00.000Z', '2026-07-02T23:59:59.999Z');
  });
});

describe('parseDateRange (timezone-aware, DST)', () => {
  // America/New_York is on EDT (UTC-4) in July. Local "today" 00:00 EDT = 04:00 UTC.
  it('anchors "today" to the local calendar day in a positive-offset-behind tz', () => {
    const r = parseDateRange('what did i capture today', NOW, 'America/New_York');
    expect(r).not.toBeNull();
    // Local 2026-07-07 00:00 EDT = 2026-07-07T04:00Z; local 23:59:59.999 = 07-08T03:59:59.999Z.
    expect(r!.from.toISOString()).toBe('2026-07-07T04:00:00.000Z');
    expect(r!.to.toISOString()).toBe('2026-07-08T03:59:59.999Z');
  });

  it('handles a positive-offset tz (Asia/Kolkata, UTC+5:30) for "yesterday"', () => {
    // At NOW (07-07 12:00 UTC) local Kolkata time is 07-07 17:30, so local
    // "yesterday" is 07-06. Local 07-06 00:00 IST = 07-05T18:30Z.
    const r = parseDateRange('what did i do yesterday', NOW, 'Asia/Kolkata');
    expect(r).not.toBeNull();
    expect(r!.from.toISOString()).toBe('2026-07-05T18:30:00.000Z');
    expect(r!.to.toISOString()).toBe('2026-07-06T18:29:59.999Z');
  });

  it('resolves the local day across a UTC date boundary (late-evening negative-offset tz)', () => {
    // Pick an instant where the UTC and New-York local calendar days differ:
    // 2026-03-09 02:00 UTC. By then NY has already sprung forward to EDT (UTC-4),
    // so local time is 2026-03-08 22:00 — still the 03-08 local day, not 03-09.
    const lateNight = new Date('2026-03-09T02:00:00.000Z');
    const r = parseDateRange('what did i capture today', lateNight, 'America/New_York');
    expect(r).not.toBeNull();
    // Local day resolves to 03-08 (NOT the UTC day 03-09) — the tz-aware win. Offset
    // at `now` is EDT (-4), so local 03-08 00:00 = 03-08T04:00Z. (Documented ±1h DST
    // approximation: the offset at `now` is used for the whole window's conversion.)
    expect(r!.from.toISOString()).toBe('2026-03-08T04:00:00.000Z');
  });

  it('never reads the wall clock — the same (query, now, tz) is stable across calls', () => {
    const a = parseDateRange('last week', NOW);
    const b = parseDateRange('last week', NOW);
    expect(a!.from.toISOString()).toBe(b!.from.toISOString());
    expect(a!.to.toISOString()).toBe(b!.to.toISOString());
  });
});
