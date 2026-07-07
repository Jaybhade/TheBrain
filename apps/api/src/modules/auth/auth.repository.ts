import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { users, type UserRow } from '../../db/schema.js';
import type { UserRole, UserStatus } from '@thebrain/types';
import type { UserRecord } from './auth.types.js';

/**
 * Postgres-backed user store (Drizzle). Replaces the former in-memory map;
 * the service/controller are untouched — same method names and return types.
 */

/** Map a DB row → the camelCase `UserRecord` contract (timestamps → ISO). */
function toRecord(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    role: row.role as UserRole,
    status: row.status as UserStatus,
    passwordHash: row.passwordHash,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

class AuthRepository {
  async findByEmail(email: string): Promise<UserRecord | null> {
    const [row] = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
    return row ? toRecord(row) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const [row] = await db.select().from(users).where(eq(users.id, id));
    return row ? toRecord(row) : null;
  }

  async create(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<UserRecord> {
    const [row] = await db
      .insert(users)
      .values({
        email: input.email.toLowerCase(),
        displayName: input.displayName,
        passwordHash: input.passwordHash,
      })
      .returning();
    return toRecord(row!);
  }

  /**
   * Stamp `last_active_at = now` (#62). Called whenever a session is issued
   * (register/login/refresh), so the operator user list reflects recent activity.
   * A single indexed-PK update — cheap enough for the token-issue path.
   */
  async touchLastActive(userId: string, now: Date = new Date()): Promise<void> {
    await db.update(users).set({ lastActiveAt: now }).where(eq(users.id, userId));
  }

  /**
   * The account's lifecycle status (#267) by id, or null if no such user. A
   * single-column, PK-indexed read — the per-request enforcement `requireAuth`
   * does on the access-token path so a suspension BITES before the short-lived
   * access token expires (the JWT itself carries no status, and there is no
   * per-request session row on the stateless access path to piggyback on).
   */
  async findStatusById(userId: string): Promise<UserStatus | null> {
    const [row] = await db
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row ? (row.status as UserStatus) : null;
  }
}

export const authRepository = new AuthRepository();
