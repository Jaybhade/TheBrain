import { describe, it, expect } from 'vitest';
import { parseReminder } from '../src/modules/memory/reminder-parse.js';

/**
 * The "one dumb rule" parser (#9) — deterministic, no DB. A capture becomes a
 * reminder only when it reads like an intention AND has a future time.
 */
describe('parseReminder — the one dumb rule', () => {
  const now = new Date('2026-06-28T12:00:00.000Z');

  it('parses "remind me … Friday" into a future ISO time + phrase', () => {
    const out = parseReminder('remind me to call Sam Friday', now);
    expect(out).not.toBeNull();
    expect(new Date(out!.deliverAtIso).getTime()).toBeGreaterThan(now.getTime());
    expect(out!.phrase.toLowerCase()).toContain('friday');
  });

  it('parses a near-future relative phrase ("in 2 seconds")', () => {
    const out = parseReminder('remind me to stretch in 2 seconds', now);
    expect(out).not.toBeNull();
    const delta = new Date(out!.deliverAtIso).getTime() - now.getTime();
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThanOrEqual(5000);
  });

  it('returns null when the text is not an intention (no "remind"/"remember")', () => {
    expect(parseReminder('had coffee with Sam on Friday', now)).toBeNull();
  });

  it('returns null when an intention has no parseable time', () => {
    expect(parseReminder('remind me to call Sam', now)).toBeNull();
  });

  it('returns null for a past time (not strictly future)', () => {
    expect(parseReminder('remind me to call Sam yesterday', now)).toBeNull();
  });

  it('matches "remember to" as an intention', () => {
    const out = parseReminder('remember to submit the report tomorrow', now);
    expect(out).not.toBeNull();
  });
});
