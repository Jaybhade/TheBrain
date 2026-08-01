/**
 * Tiny, dependency-free JWT helpers for the browser admin (#51).
 *
 * The access token lives only in memory; we still need to read its `exp` to
 * schedule a silent refresh just before it lapses. We decode the payload
 * (the middle base64url segment) WITHOUT verifying the signature — verification
 * is the API's job; the client only needs the expiry hint.
 */

/** Base64url-decode a string in both browser and Node (test) environments. */
function base64UrlDecode(segment: string): string {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  if (typeof atob === 'function') {
    return atob(padded);
  }
  // Node fallback (used by the unit test).
  return Buffer.from(padded, 'base64').toString('binary');
}

/** Extract the `exp` (seconds since epoch) from a JWT, or null if unparseable. */
export function getTokenExp(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1]!)) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

/**
 * True when the token expires within `skewSeconds` of `now` (or is already
 * expired / unparseable). Drives the "refresh at exp - 60s" scheduler and the
 * decision to proactively refresh.
 */
export function isExpiringSoon(token: string, nowMs = Date.now(), skewSeconds = 60): boolean {
  const exp = getTokenExp(token);
  if (exp === null) return true;
  return exp * 1000 - nowMs <= skewSeconds * 1000;
}

/**
 * The shortest delay we will EVER schedule a silent refresh at.
 *
 * Without a floor this function returns 0 whenever the token's remaining life is
 * under the skew window, and the caller's `setTimeout(…, 0)` refreshes
 * instantly — producing a token that is ALSO inside the window, which schedules
 * another 0. That is an unbounded tight loop, not a retry: measured at ~180
 * requests/second against `/auth/refresh`, 32,915 calls in a few minutes, every
 * one returning 200. A floor makes the pathological case slow instead of hot.
 */
export const MIN_REFRESH_DELAY_MS = 5_000;

/**
 * Milliseconds until a silent refresh should fire: `exp - skew`, floored at
 * {@link MIN_REFRESH_DELAY_MS}.
 *
 * The skew ADAPTS to the token's lifetime. A fixed 60s skew is meaningless for a
 * token that only lives 15s — it puts every refresh permanently "due", which is
 * how the loop above starts. So for short-lived tokens we refresh at half the
 * remaining life instead, which always leaves real time on the clock.
 *
 * Returns the floor (not 0) when the token is unparseable or already expired: a
 * refresh is still wanted, but it must never be schedulable at zero delay.
 */
export function msUntilRefresh(token: string, nowMs = Date.now(), skewSeconds = 60): number {
  const exp = getTokenExp(token);
  if (exp === null) return MIN_REFRESH_DELAY_MS;

  const remainingMs = exp * 1000 - nowMs;
  if (remainingMs <= 0) return MIN_REFRESH_DELAY_MS;

  // Never reserve more skew than half the life we actually have left.
  const skewMs = Math.min(skewSeconds * 1000, remainingMs / 2);
  return Math.max(MIN_REFRESH_DELAY_MS, remainingMs - skewMs);
}
