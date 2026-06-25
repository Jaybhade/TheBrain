import { randomUUID } from 'node:crypto';
import type { UserRecord } from './auth.types.js';

/**
 * In-memory user store — a stand-in for the Postgres `users` table.
 * Swap this implementation for a real repository (Neon/Prisma/Drizzle)
 * without touching the service or controller.
 */
class AuthRepository {
  private readonly byId = new Map<string, UserRecord>();
  private readonly idByEmail = new Map<string, string>();

  async findByEmail(email: string): Promise<UserRecord | null> {
    const id = this.idByEmail.get(email.toLowerCase());
    return id ? (this.byId.get(id) ?? null) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    return this.byId.get(id) ?? null;
  }

  async create(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<UserRecord> {
    const now = new Date().toISOString();
    const record: UserRecord = {
      id: randomUUID(),
      email: input.email.toLowerCase(),
      displayName: input.displayName,
      role: 'user',
      passwordHash: input.passwordHash,
      createdAt: now,
      updatedAt: now,
    };
    this.byId.set(record.id, record);
    this.idByEmail.set(record.email, record.id);
    return record;
  }
}

export const authRepository = new AuthRepository();
