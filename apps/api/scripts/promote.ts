/**
 * Bootstrap the first admin / superadmin (#315 finding 6).
 *
 * A fresh DB has zero admins and no supported way to make one: register always
 * yields `role='user'`, and the role endpoint is behind `requireRole('admin')`.
 * Run this once after `pnpm --filter @thebrain/api seed`:
 *
 *   pnpm --filter @thebrain/api promote -- demo@thebrain.dev superadmin
 *
 * `superadmin` is what /ops Runtime Config (#254) and Feature Flags (#264) need
 * — at plain `admin` those panels render "Insufficient role".
 *
 * Goes through `adminRepository.updateRole`, never raw SQL (invariant §2.1), and
 * refuses to run in production like `seed.ts` does.
 */
import { sql } from '../src/db/client.js';
import { env } from '../src/config/env.js';
import { assertNotProduction, parsePromoteArgs } from '../src/dev/promote.js';
import { adminRepository } from '../src/modules/admin/admin.repository.js';
import { authRepository } from '../src/modules/auth/auth.repository.js';

async function main(): Promise<void> {
  assertNotProduction(env.NODE_ENV);

  const { email, role } = parsePromoteArgs(process.argv.slice(2));

  const user = await authRepository.findByEmail(email);
  if (!user) {
    throw new Error(
      `no user with email ${email} — register one first, or run ` +
        `\`pnpm --filter @thebrain/api seed\` to create demo@thebrain.dev`,
    );
  }

  if (user.role === role) {
    console.log(`${email} is already ${role} — nothing to do`);
    return;
  }

  const updated = await adminRepository.updateRole(user.id, role);
  if (!updated) throw new Error(`failed to update the role for ${email}`);

  console.log(`promoted ${email}: ${user.role} → ${updated}`);
}

main()
  .then(() => sql.end())
  .then(() => process.exit(0))
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await sql.end();
    process.exit(1);
  });
