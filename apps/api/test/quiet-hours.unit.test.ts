import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUIET_WINDOW,
  isQuietHours,
  nextWindowEnd,
} from '../src/modules/notifications/quiet-hours.js';

/**
 * Quiet-hours / circadian core (#116, ADR-0004) — pure, no DB, no clock. Every
 * case injects a FIXED `now` + `tz` (the AC's "hermetic fixed clock + tz"). The
 * default window is 22:00–08:00 local.
 */
describe('isQuietHours — overnight 22:00–08:00 local (#116)', () => {
  it('holds a 23:00-local instant (quiet) across tz', () => {
    // 2026-07-01T23:00 local in each tz → the corresponding UTC instant.
    expect(isQuietHours(new Date('2026-07-01T23:00:00Z'), 'UTC')).toBe(true);
    // New York in July is UTC-4 → 23:00 local = 03:00Z next day.
    expect(isQuietHours(new Date('2026-07-02T03:00:00Z'), 'America/New_York')).toBe(true);
    // Kolkata is UTC+5:30 → 23:00 local = 17:30Z.
    expect(isQuietHours(new Date('2026-07-01T17:30:00Z'), 'Asia/Kolkata')).toBe(true);
  });

  it('holds an early-morning 03:00-local instant (quiet, past the wrap)', () => {
    expect(isQuietHours(new Date('2026-07-01T03:00:00Z'), 'UTC')).toBe(true);
    expect(isQuietHours(new Date('2026-07-01T07:00:00Z'), 'America/New_York')).toBe(true); // 03:00 local
  });

  it('does NOT hold a 12:00-local instant (delivers)', () => {
    expect(isQuietHours(new Date('2026-07-01T12:00:00Z'), 'UTC')).toBe(false);
    expect(isQuietHours(new Date('2026-07-01T16:00:00Z'), 'America/New_York')).toBe(false); // 12:00 local
    expect(isQuietHours(new Date('2026-07-01T06:30:00Z'), 'Asia/Kolkata')).toBe(false); // 12:00 local
  });

  it('treats the boundaries correctly (22:00 quiet, 08:00 not)', () => {
    expect(isQuietHours(new Date('2026-07-01T22:00:00Z'), 'UTC')).toBe(true); // window opens
    expect(isQuietHours(new Date('2026-07-01T08:00:00Z'), 'UTC')).toBe(false); // window closed (exclusive)
    expect(isQuietHours(new Date('2026-07-01T07:59:00Z'), 'UTC')).toBe(true); // still quiet
  });

  it('exposes the ADR-0004 default window', () => {
    expect(DEFAULT_QUIET_WINDOW).toEqual({ startHour: 22, endHour: 8 });
  });
});

describe('nextWindowEnd — next local 08:00 as a UTC instant (#116)', () => {
  it('same local day when it is still before 08:00 (03:00 local)', () => {
    // 03:00 UTC → next 08:00 is 08:00 UTC the SAME day.
    expect(nextWindowEnd(new Date('2026-07-01T03:00:00Z'), 'UTC').toISOString()).toBe(
      '2026-07-01T08:00:00.000Z',
    );
  });

  it('next local day when it is already past 08:00 (23:30 local)', () => {
    // 23:30 UTC → next 08:00 is 08:00 UTC the NEXT day.
    expect(nextWindowEnd(new Date('2026-07-01T23:30:00Z'), 'UTC').toISOString()).toBe(
      '2026-07-02T08:00:00.000Z',
    );
  });

  it('resolves 08:00-local to the correct UTC instant for America/New_York (UTC-4 in July)', () => {
    // 23:30 local NY = 03:30Z on 07-02. Next 08:00 local NY = 12:00Z on 07-02.
    const end = nextWindowEnd(new Date('2026-07-02T03:30:00Z'), 'America/New_York');
    expect(end.toISOString()).toBe('2026-07-02T12:00:00.000Z');
  });

  it('resolves 08:00-local to the correct UTC instant for Asia/Kolkata (UTC+5:30)', () => {
    // 23:00 local Kolkata = 17:30Z on 07-01. Next 08:00 local = 02:30Z on 07-02.
    const end = nextWindowEnd(new Date('2026-07-01T17:30:00Z'), 'Asia/Kolkata');
    expect(end.toISOString()).toBe('2026-07-02T02:30:00.000Z');
  });

  it('same local day (before 08:00) for Kolkata', () => {
    // 03:00 local Kolkata = 21:30Z prev day. Next 08:00 local = 02:30Z same local day.
    const end = nextWindowEnd(new Date('2026-06-30T21:30:00Z'), 'Asia/Kolkata');
    expect(end.toISOString()).toBe('2026-07-01T02:30:00.000Z');
  });
});
