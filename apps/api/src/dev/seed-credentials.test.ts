import { describe, expect, it } from 'vitest';
import { loginRequestSchema, registerRequestSchema, userRoleSchema } from '@thebrain/types';
import { DEMO_CREDENTIALS, resolveSeedRole } from './seed-credentials.js';

/**
 * #315 finding 7 — the seed's demo password could not round-trip through the
 * public API. `seed.ts` bcrypted the literal `demo` (4 chars), but
 * `registerRequestSchema` enforces `password: z.string().min(8)`. Login worked
 * (`min(1)`), so the account was usable but not reproducible through any public
 * endpoint — a trap for anyone scripting against the seeded user.
 *
 * This is the executable version of "the seed account is reproducible".
 */

describe('DEMO_CREDENTIALS', () => {
  it('satisfies the public register contract, so the seed account is reproducible', () => {
    const result = registerRequestSchema.safeParse({
      email: DEMO_CREDENTIALS.email,
      password: DEMO_CREDENTIALS.password,
      displayName: DEMO_CREDENTIALS.displayName,
    });
    expect(result.success).toBe(true);
  });

  it('satisfies the login contract too', () => {
    const result = loginRequestSchema.safeParse({
      email: DEMO_CREDENTIALS.email,
      password: DEMO_CREDENTIALS.password,
    });
    expect(result.success).toBe(true);
  });
});

describe('resolveSeedRole', () => {
  it('defaults to plain user when SEED_ROLE is unset', () => {
    expect(resolveSeedRole(undefined)).toBe('user');
  });

  it('honours an explicit role so /ops is reachable in local dev', () => {
    expect(resolveSeedRole('superadmin')).toBe('superadmin');
    expect(resolveSeedRole('admin')).toBe('admin');
  });

  it('trims and lowercases what came off the environment', () => {
    expect(resolveSeedRole('  SUPERADMIN  ')).toBe('superadmin');
  });

  it('treats an empty value as unset rather than an error', () => {
    expect(resolveSeedRole('')).toBe('user');
    expect(resolveSeedRole('   ')).toBe('user');
  });

  it('rejects an unknown role instead of silently seeding a plain user', () => {
    expect(() => resolveSeedRole('root')).toThrow(/SEED_ROLE/);
  });

  it('only ever returns a role from the canonical set', () => {
    expect(userRoleSchema.safeParse(resolveSeedRole('admin')).success).toBe(true);
  });
});
