import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type {
  AuthResult,
  AuthTokens,
  JwtPayload,
  LoginRequest,
  RegisterRequest,
  User,
} from '@thebrain/types';
import { env } from '../../config/env.js';
import { ApiError } from '../../shared/http/api-error.js';
import { authRepository } from './auth.repository.js';
import { refreshTokenRepository } from './refresh-token.repository.js';
import type { UserRecord } from './auth.types.js';

const SALT_ROUNDS = 12;

/**
 * The lockout error a suspended account hits at every gate (#267). A 401 with a
 * DISTINCT machine-readable code (`ACCOUNT_SUSPENDED`) so a client can tell
 * "suspended" apart from "bad credentials" / "expired token" — and no detail
 * leak beyond "account suspended".
 */
export function accountSuspendedError(): ApiError {
  return new ApiError(401, 'ACCOUNT_SUSPENDED', 'Account suspended');
}

function toPublicUser(record: UserRecord): User {
  const { passwordHash: _passwordHash, ...user } = record;
  return user;
}

/** Deterministic hash of a refresh token — only the hash is ever persisted. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Sign a new access + refresh pair and persist the refresh token (by hash) so
 * it can be rotated/revoked. Refresh tokens are single-use.
 */
async function issueTokens(user: User): Promise<AuthTokens> {
  const payload: JwtPayload = { sub: user.id, email: user.email, role: user.role };
  const accessToken = jwt.sign(payload, env.JWT_ACCESS_SECRET, { expiresIn: env.JWT_ACCESS_TTL });
  // `jti` makes every refresh token unique even when issued within the same
  // second for the same user, so rotation always swaps to a distinct hash.
  const refreshToken = jwt.sign({ sub: user.id, jti: randomUUID() }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_TTL,
  });
  await refreshTokenRepository.create({
    userId: user.id,
    tokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + env.JWT_REFRESH_TTL * 1000),
  });
  // Stamp activity on every session issuance (register/login/refresh) so the
  // operator user list (#62) reflects when the user was last seen.
  await authRepository.touchLastActive(user.id);
  return { accessToken, refreshToken, expiresIn: env.JWT_ACCESS_TTL };
}

export const authService = {
  async register(input: RegisterRequest): Promise<AuthResult> {
    const existing = await authRepository.findByEmail(input.email);
    if (existing) throw ApiError.conflict('Email already registered');

    const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
    const record = await authRepository.create({
      email: input.email,
      displayName: input.displayName,
      passwordHash,
    });

    const user = toPublicUser(record);
    return { user, tokens: await issueTokens(user) };
  },

  async login(input: LoginRequest): Promise<AuthResult> {
    const record = await authRepository.findByEmail(input.email);
    if (!record) throw ApiError.unauthorized('Invalid credentials');

    const valid = await bcrypt.compare(input.password, record.passwordHash);
    if (!valid) throw ApiError.unauthorized('Invalid credentials');

    // A suspended account is locked out at the login gate (#267) — checked only
    // AFTER a valid password so we never reveal suspension to an attacker who
    // doesn't already hold the credentials.
    if (record.status === 'suspended') throw accountSuspendedError();

    const user = toPublicUser(record);
    return { user, tokens: await issueTokens(user) };
  },

  async refresh(refreshToken: string): Promise<AuthResult> {
    let sub: string;
    try {
      const decoded = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as { sub: string };
      sub = decoded.sub;
    } catch {
      throw ApiError.unauthorized('Invalid refresh token');
    }

    // The token must still be live in the store — single-use rotation means a
    // replayed (already-rotated), revoked, or expired token is rejected.
    const tokenHash = hashToken(refreshToken);
    const stored = await refreshTokenRepository.findActiveByHash(tokenHash);
    if (!stored || stored.userId !== sub) throw ApiError.unauthorized('Invalid refresh token');

    const record = await authRepository.findById(sub);
    if (!record) throw ApiError.unauthorized('Invalid refresh token');

    // A suspended account cannot mint a fresh session (#267) even holding a
    // still-live refresh token. Suspend already revokes all refresh tokens, but
    // this is the belt-and-braces gate for any token issued in a race.
    if (record.status === 'suspended') throw accountSuspendedError();

    // Rotate: revoke the presented token, then issue + persist a fresh pair.
    await refreshTokenRepository.revokeByHash(tokenHash);

    const user = toPublicUser(record);
    return { user, tokens: await issueTokens(user) };
  },

  async logout(refreshToken: string): Promise<void> {
    // Best-effort revocation; an invalid/unknown token is a no-op.
    await refreshTokenRepository.revokeByHash(hashToken(refreshToken));
  },

  verifyAccessToken(token: string): JwtPayload {
    try {
      return jwt.verify(token, env.JWT_ACCESS_SECRET) as JwtPayload;
    } catch {
      throw ApiError.unauthorized('Invalid or expired token');
    }
  },

  async me(userId: string): Promise<User> {
    const record = await authRepository.findById(userId);
    if (!record) throw ApiError.notFound('User not found');
    return toPublicUser(record);
  },
};
