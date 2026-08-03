import { USER_ROLES, userRoleSchema, type UserRole } from '@thebrain/types';

/**
 * The seeded demo account (#315 findings 6 + 7).
 *
 * Lives in `src/` rather than in `scripts/seed.ts` so the credentials can be
 * asserted against the public zod contracts in a unit test. The password used
 * to be the literal `demo` — 4 chars, which `registerRequestSchema` rejects
 * (`min(8)`) even though login accepted it (`min(1)`). The account was usable
 * but not reproducible through any public endpoint.
 */
export const DEMO_CREDENTIALS = {
  email: 'demo@thebrain.dev',
  /** >= 8 chars so the same account could be created via POST /auth/register. */
  password: 'demo-password',
  displayName: 'Demo User',
} as const;

/**
 * Resolve the role the seeded demo user should get, from `SEED_ROLE`.
 *
 * Defaults to `user` so seeding never silently mints privilege. Set
 * `SEED_ROLE=superadmin` for local dev: /ops Runtime Config (#254) and Feature
 * Flags (#264) both require `superadmin` and render "Insufficient role" at
 * plain `admin`.
 *
 * Throws on an unrecognised value — a typo'd `SEED_ROLE=supperadmin` that
 * quietly produced a plain user would send the operator hunting through the
 * admin UI for a permissions bug that isn't there.
 */
export function resolveSeedRole(raw: string | undefined): UserRole {
  const value = raw?.trim().toLowerCase();
  if (!value) return 'user';

  const parsed = userRoleSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`SEED_ROLE="${raw}" is not a role — expected one of: ${USER_ROLES.join(', ')}`);
  }
  return parsed.data;
}
