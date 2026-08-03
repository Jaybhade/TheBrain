import { describe, expect, it } from 'vitest';
import { USER_ROLES } from '@thebrain/types';
import { assertNotProduction, parsePromoteArgs } from './promote.js';

/**
 * #315 finding 6 — the bootstrap path for the first admin/superadmin. Before
 * this, a fresh DB had zero admins and the only way to make one was a raw
 * `UPDATE users SET role=…`, which is exactly what invariant §2.1 forbids.
 *
 * These cover the argument contract and the production guard — the parts that
 * must be right before the script is allowed anywhere near the users table.
 */

describe('parsePromoteArgs', () => {
  it('parses an email and role pair', () => {
    expect(parsePromoteArgs(['demo@thebrain.dev', 'admin'])).toEqual({
      email: 'demo@thebrain.dev',
      role: 'admin',
    });
  });

  it('tolerates the `--` separator pnpm forwards to the script', () => {
    // `pnpm --filter @thebrain/api promote -- demo@thebrain.dev superadmin`
    // reaches the script as ['--', 'demo@thebrain.dev', 'superadmin'] — the
    // documented invocation must not fail on its own separator.
    expect(parsePromoteArgs(['--', 'demo@thebrain.dev', 'superadmin'])).toEqual({
      email: 'demo@thebrain.dev',
      role: 'superadmin',
    });
  });

  it('accepts every role in the canonical set', () => {
    for (const role of USER_ROLES) {
      expect(parsePromoteArgs(['demo@thebrain.dev', role]).role).toBe(role);
    }
  });

  it('lowercases the email so it matches how the repository stores it', () => {
    expect(parsePromoteArgs(['Demo@TheBrain.DEV', 'superadmin']).email).toBe('demo@thebrain.dev');
  });

  it('rejects an unknown role and names the valid ones', () => {
    expect(() => parsePromoteArgs(['demo@thebrain.dev', 'root'])).toThrow(
      /user, admin, superadmin/,
    );
  });

  it('rejects a missing role with usage', () => {
    expect(() => parsePromoteArgs(['demo@thebrain.dev'])).toThrow(/usage/i);
  });

  it('rejects no arguments at all with usage', () => {
    expect(() => parsePromoteArgs([])).toThrow(/usage/i);
  });

  it('rejects a value that is not an email', () => {
    expect(() => parsePromoteArgs(['not-an-email', 'admin'])).toThrow(/email/i);
  });
});

describe('assertNotProduction', () => {
  it('refuses to run in production, like the seed script does', () => {
    expect(() => assertNotProduction('production')).toThrow(/production/);
  });

  it('allows development and test', () => {
    expect(() => assertNotProduction('development')).not.toThrow();
    expect(() => assertNotProduction('test')).not.toThrow();
  });
});
