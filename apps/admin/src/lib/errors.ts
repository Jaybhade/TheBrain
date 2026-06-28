/**
 * Pure error-to-copy mapping for the admin UI (#58).
 *
 * The single rule: the user never sees raw JSON, a stack trace, or an opaque
 * machine string. Every caught error funnels through `toUserMessage` so the
 * surface is consistent and safe.
 *
 * Kept side-effect free and DOM-free so it unit-tests under vitest without
 * jsdom, matching the established pure-helper pattern (pagination.ts etc.).
 */

/** Shown for network / offline / 5xx failures — pairs with a retry affordance. */
export const NETWORK_MESSAGE = 'Something went wrong — try again.';

/** Shown when we have nothing safe or specific to say. */
export const GENERIC_MESSAGE = 'Something went wrong. Please try again.';

/** A message that looks like it came off the wire / a thrown internal: JSON or a stack. */
function looksUnsafe(message: string): boolean {
  const trimmed = message.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return true;
  // V8 stack frames: "\n    at fn (file:line:col)".
  if (/\n\s+at\s/.test(message)) return true;
  return false;
}

/** A message that smells like a transport failure rather than a domain error. */
function looksLikeNetwork(message: string): boolean {
  const m = message.toLowerCase();
  if (m.includes('failed to fetch')) return true;
  if (m.includes('networkerror')) return true;
  if (m.includes('fetch')) return true;
  // 5xx status text, e.g. "502 Bad Gateway", "Internal Server Error (500)".
  if (/\b5\d{2}\b/.test(message)) return true;
  if (m.includes('internal server error')) return true;
  return false;
}

/**
 * Map any thrown value to a friendly, leak-free message.
 *
 * - Network / offline / 5xx → {@link NETWORK_MESSAGE} (retryable).
 * - A normal Error with a human-looking message → that message verbatim.
 * - Anything else (JSON/stack message, non-Error, empty) → {@link GENERIC_MESSAGE}.
 */
export function toUserMessage(err: unknown): string {
  // A fetch network failure is a TypeError in browsers; check first.
  if (err instanceof TypeError && looksLikeNetwork(err.message)) {
    return NETWORK_MESSAGE;
  }

  if (err instanceof Error) {
    const message = err.message ?? '';
    const trimmed = message.trim();
    if (!trimmed) return GENERIC_MESSAGE;
    // An unsafe (JSON / stack) message is never shown, even if it happens to
    // contain digits that look like a status code.
    if (looksUnsafe(message)) return GENERIC_MESSAGE;
    if (looksLikeNetwork(message)) return NETWORK_MESSAGE;
    return trimmed;
  }

  return GENERIC_MESSAGE;
}
