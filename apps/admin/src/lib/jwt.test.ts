import { describe, expect, it } from 'vitest';
import { getTokenExp, isExpiringSoon, msUntilRefresh } from './jwt';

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

  it('msUntilRefresh: clamps to 0 when within the skew window or unparseable', () => {
    expect(msUntilRefresh(makeJwt({ exp: now / 1000 + 30 }), now)).toBe(0);
    expect(msUntilRefresh('garbage', now)).toBe(0);
  });
});
