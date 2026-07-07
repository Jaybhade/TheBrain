import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { refreshTokens, type RefreshTokenRow } from '../../db/schema.js';

/**
 * Postgres-backed refresh-token store (Drizzle). Only ever stores a SHA-256
 * hash of the raw token, never the token itself. Backs the single-use
 * rotation logic in `authService`.
 */
class RefreshTokenRepository {
  /** Persist a freshly-issued refresh token (by hash). */
  async create(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<RefreshTokenRow> {
    const [row] = await db
      .insert(refreshTokens)
      .values({
        userId: input.userId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
      })
      .returning();
    return row!;
  }

  /** Find a token row by hash that is not revoked and not expired. */
  async findActiveByHash(tokenHash: string): Promise<RefreshTokenRow | null> {
    const [row] = await db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)));
    if (!row) return null;
    if (row.expiresAt.getTime() <= Date.now()) return null;
    return row;
  }

  /** Revoke a token row by hash (idempotent — no-op if already revoked/missing). */
  async revokeByHash(tokenHash: string): Promise<void> {
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)));
  }

  /**
   * Revoke ALL of a user's active refresh tokens (#62, operator session revoke).
   * Only touches not-yet-revoked rows, so it's idempotent and the returned count
   * reflects the sessions actually killed by THIS call. The user's current access
   * token keeps working until it expires (short TTL); with no valid refresh token
   * they can't mint a new session.
   */
  async revokeAllForUser(userId: string): Promise<number> {
    const revoked = await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
      .returning({ id: refreshTokens.id });
    return revoked.length;
  }
}

export const refreshTokenRepository = new RefreshTokenRepository();
