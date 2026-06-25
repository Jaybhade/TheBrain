import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { users, type UserRow } from '../../db/schema.js';
import type { UserRole } from '@thebrain/types';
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
}

export const authRepository = new AuthRepository();
