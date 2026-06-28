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
 * Milliseconds until a silent refresh should fire: `exp - skewSeconds`, clamped
 * to >= 0. Returns 0 when already within the skew window or unparseable, so the
 * caller refreshes immediately.
 */
export function msUntilRefresh(token: string, nowMs = Date.now(), skewSeconds = 60): number {
  const exp = getTokenExp(token);
  if (exp === null) return 0;
  return Math.max(0, exp * 1000 - skewSeconds * 1000 - nowMs);
}
