import * as chrono from 'chrono-node';

/**
 * The "one dumb rule" (#9): turn a captured thought into a prospective memory
 * with a parsed time trigger — no triage/budget/quiet-hours/recurrence (that's
 * Phase 1 / #18). A capture becomes a reminder only when BOTH:
 *   1. it reads like an intention ("remind me", "remember to", …), AND
 *   2. chrono parses a concrete FUTURE datetime out of the text.
 * Otherwise the capture stays episodic and unchanged.
 */

/**
 * Cheap intention heuristic. Deliberately simple for the dumb rule — a real
 * classifier (#6/#18) replaces this. Matched case-insensitively against the
 * raw capture text.
 */
const INTENTION_PATTERNS: RegExp[] = [
  /\bremind me\b/i,
  /\bremember to\b/i,
  /\bdon'?t forget\b/i,
  /\bremind\b.*\bto\b/i,
];

function looksLikeIntention(text: string): boolean {
  return INTENTION_PATTERNS.some((re) => re.test(text));
}

/** A successfully parsed reminder trigger. */
export interface ReminderTrigger {
  /** The parsed fire time as an ISO-8601 string. */
  deliverAtIso: string;
  /** The raw phrase chrono matched (e.g. "Friday", "in 2 seconds"). */
  phrase: string;
}

/**
 * Parse a reminder out of a capture. Returns `null` when the text is not an
 * intention or has no future time. `now` is injectable so tests are deterministic.
 *
 * We use chrono's strict parser to avoid over-eager matches, but a near-future
 * relative phrase like "in 2 seconds" still resolves. Only times strictly AFTER
 * `now` arm a reminder — a past time is treated as "no reminder".
 */
export function parseReminder(text: string, now: Date = new Date()): ReminderTrigger | null {
  if (!looksLikeIntention(text)) return null;

  const results = chrono.parse(text, now, { forwardDate: true });
  if (results.length === 0) return null;

  // Take the first parsed reference; chrono returns them in text order.
  const result = results[0]!;
  const date = result.start.date();
  if (!(date.getTime() > now.getTime())) return null; // not strictly future → no reminder.

  return { deliverAtIso: date.toISOString(), phrase: result.text };
}
