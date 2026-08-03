import { USER_ROLES, userRoleSchema, type UserRole } from '@thebrain/types';

/**
 * Argument contract + guards for the `promote` script (#315 finding 6).
 *
 * A fresh DB has zero admins: `POST /auth/register` always yields `role='user'`
 * (the column default — the service never sets a role) and
 * `PATCH /admin/users/:id/role` sits behind `requireRole('admin')`, so there is
 * no supported way in. The documented workaround was a raw
 * `UPDATE users SET role='admin' …`, i.e. exactly the repository bypass that
 * invariant §2.1 forbids. This gives the bootstrap a real, audited-shape path.
 *
 * Pure and side-effect free so it can be unit-tested without a database; the
 * script in `scripts/promote.ts` is the thin DB-touching shell around it.
 */

export const PROMOTE_USAGE = `usage: pnpm --filter @thebrain/api promote -- <email> <role>
  role: ${USER_ROLES.join(' | ')}
  e.g.: pnpm --filter @thebrain/api promote -- demo@thebrain.dev superadmin`;

export interface PromoteArgs {
  email: string;
  role: UserRole;
}

/**
 * Parse `<email> <role>` off the CLI tail. Throws with usage rather than
 * defaulting anything — silently promoting the wrong account or to the wrong
 * role is worse than making the operator retype the command.
 */
export function parsePromoteArgs(argv: readonly string[]): PromoteArgs {
  // `pnpm --filter … promote -- <email> <role>` forwards the `--` separator
  // through to the script, so argv arrives as ['--', email, role]. Drop it, and
  // accept the form without it too (`tsx scripts/promote.ts a@b.c admin`).
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const [rawEmail, rawRole, ...extra] = args;

  if (rawEmail === undefined || rawRole === undefined) {
    throw new Error(`expected an email and a role\n\n${PROMOTE_USAGE}`);
  }
  if (extra.length > 0) {
    throw new Error(`unexpected extra arguments: ${extra.join(' ')}\n\n${PROMOTE_USAGE}`);
  }

  const email = rawEmail.trim().toLowerCase();
  // Deliberately loose: the repository is the authority on which addresses
  // exist. This only catches an operator swapping the two positional args.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error(`"${rawEmail}" is not a valid email\n\n${PROMOTE_USAGE}`);
  }

  const role = userRoleSchema.safeParse(rawRole);
  if (!role.success) {
    throw new Error(`"${rawRole}" is not a role — expected one of: ${USER_ROLES.join(', ')}`);
  }

  return { email, role: role.data };
}

/**
 * Refuse to run against production, mirroring `scripts/seed.ts`. Role escalation
 * in prod goes through the audited `PATCH /admin/users/:id/role` endpoint, which
 * records an actor in `admin_audit_log`; this script records nobody.
 */
export function assertNotProduction(nodeEnv: string): void {
  if (nodeEnv === 'production') {
    throw new Error(
      'refusing to promote in production — use PATCH /admin/users/:id/role so the change is audited',
    );
  }
}
