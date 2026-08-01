import { describe, expect, it } from 'vitest';
import { getTokenExp, isExpiringSoon, MIN_REFRESH_DELAY_MS, msUntilRefresh } from './jwt';

/** Build a fake JWT with the given payload (signature is ignored client-side). */
function makeJwt(payload: Record<string, unknown>): string {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

describe('jwt helpers', () => {
  const now = 1_700_000_000_000; // fixed "now" in ms

  it('getTokenExp extracts a numeric exp', () => {
    const token = makeJwt({ sub: 'u1', exp: 1_700_000_900 });
    expect(getTokenExp(token)).toBe(1_700_000_900);
  });

  it('getTokenExp returns null for malformed / non-JWT input', () => {
    expect(getTokenExp('not-a-jwt')).toBeNull();
    expect(getTokenExp('a.b')).toBeNull();
    expect(getTokenExp(`${'x'.repeat(4)}.@@@.sig`)).toBeNull();
  });

  it('getTokenExp returns null when exp is missing or non-numeric', () => {
    expect(getTokenExp(makeJwt({ sub: 'u1' }))).toBeNull();
    expect(getTokenExp(makeJwt({ sub: 'u1', exp: 'soon' }))).toBeNull();
  });

  it('isExpiringSoon: false when comfortably in the future', () => {
    const token = makeJwt({ exp: now / 1000 + 900 }); // +15min
    expect(isExpiringSoon(token, now)).toBe(false);
  });

  it('isExpiringSoon: true inside the 60s skew window', () => {
    const token = makeJwt({ exp: now / 1000 + 30 }); // +30s
    expect(isExpiringSoon(token, now)).toBe(true);
  });

  it('isExpiringSoon: true when already expired or unparseable', () => {
    expect(isExpiringSoon(makeJwt({ exp: now / 1000 - 10 }), now)).toBe(true);
    expect(isExpiringSoon('garbage', now)).toBe(true);
  });

  it('msUntilRefresh: schedules at exp - 60s', () => {
    const token = makeJwt({ exp: now / 1000 + 900 }); // +900s
    // (900 - 60) * 1000 = 840_000ms
    expect(msUntilRefresh(token, now)).toBe(840_000);
  });

  it('msUntilRefresh: floors — never 0 — inside the skew window or unparseable (#323)', () => {
    // This assertion previously expected 0. That WAS the bug: a 0 delay makes the
    // caller's setTimeout fire instantly, mint another short-lived token, and
    // schedule 0 again — an unbounded ~180 req/s loop against /auth/refresh.
    // A 30s token now refreshes at half its remaining life (15s), not immediately.
    expect(msUntilRefresh(makeJwt({ exp: now / 1000 + 30 }), now)).toBe(15_000);
    expect(msUntilRefresh('garbage', now)).toBe(MIN_REFRESH_DELAY_MS);
  });
});

describe('msUntilRefresh — never schedules a hot loop (#323)', () => {
  const now = 1_700_000_000_000;
  const tokenExpiringIn = (seconds: number) =>
    `x.${Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + seconds })).toString('base64url')}.y`;

  it('keeps the production delay unchanged (900s token → 840s)', () => {
    expect(msUntilRefresh(tokenExpiringIn(900), now)).toBe(840_000);
  });

  it('never returns 0 for a token shorter than the skew window', () => {
    // The regression: 15s life − 60s skew clamped to 0 → setTimeout(0) → refresh
    // → another 15s token → 0 again. ~180 req/s against /auth/refresh.
    expect(msUntilRefresh(tokenExpiringIn(15), now)).toBeGreaterThanOrEqual(MIN_REFRESH_DELAY_MS);
  });

  it('adapts the skew to short lifetimes instead of pinning them at zero', () => {
    // Half of 30s remaining, which is above the floor.
    expect(msUntilRefresh(tokenExpiringIn(30), now)).toBe(15_000);
  });

  it('floors an already-expired token rather than refreshing at zero delay', () => {
    expect(msUntilRefresh(tokenExpiringIn(-10), now)).toBe(MIN_REFRESH_DELAY_MS);
  });

  it('floors an unparseable token', () => {
    expect(msUntilRefresh('not-a-jwt', now)).toBe(MIN_REFRESH_DELAY_MS);
  });
});
