import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { UserRole } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { authRepository } from './auth.repository.js';
import { accountSuspendedError, authService } from './auth.service.js';

/**
 * Requires a valid Bearer access token; attaches `req.user`. Also enforces the
 * account lifecycle status (#267): an in-flight access token belonging to a
 * SUSPENDED user is rejected on its next request — so suspension BITES before
 * the short-lived access token would otherwise expire. The status is a single
 * PK-indexed read (the JWT itself carries no status, and the stateless access
 * path has no per-request session row to piggyback on). This is async, so it is
 * exported wrapped for Express 5 (which does not catch async rejections).
 */
async function authenticate(req: Request): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw ApiError.unauthorized('Missing bearer token');
  }
  const token = header.slice('Bearer '.length);
  const payload = authService.verifyAccessToken(token);

  const status = await authRepository.findStatusById(payload.sub);
  // A missing user (deleted since the token was minted) or a suspended one is
  // rejected — the suspended case with the distinct `ACCOUNT_SUSPENDED` code.
  if (status === null) throw ApiError.unauthorized('Invalid or expired token');
  if (status === 'suspended') throw accountSuspendedError();

  req.user = payload;
}

/** Requires a valid, non-suspended session; attaches `req.user`. */
export const requireAuth: RequestHandler = (req, _res, next) => {
  authenticate(req)
    .then(() => next())
    .catch(next);
};

/**
 * OPTIONAL auth (#264): attach `req.user` when a valid Bearer token is present,
 * else proceed anonymously. Used by the deliberately-public `/meta/client-config`
 * (#263) so an authenticated caller can receive their per-user feature-flag
 * snapshot while a logged-out client still reaches the version gate. A malformed,
 * expired, or suspended token is treated as anonymous (NOT a 401) — the endpoint
 * must never fail closed on auth, so a bad token simply yields no user. This is the
 * ONLY sanctioned place a failed authentication is swallowed; every other route
 * uses `requireAuth`.
 */
export const optionalAuth: RequestHandler = (req, _res, next) => {
  if (!req.headers.authorization?.startsWith('Bearer ')) {
    next();
    return;
  }
  authenticate(req)
    .then(() => next())
    // A present-but-invalid token → anonymous, not an error. Never fail closed.
    .catch(() => next());
};

/**
 * Role rank — higher outranks lower. A user's role satisfies any required role
 * at or below its own rank, so `superadmin` implies `admin` implies `user`.
 * Unknown roles rank -1 and satisfy nothing.
 */
const ROLE_RANK: Record<UserRole, number> = { user: 0, admin: 1, superadmin: 2 };

function rankOf(role: string): number {
  return role in ROLE_RANK ? ROLE_RANK[role as UserRole] : -1;
}

/**
 * Pure predicate: does `held` satisfy a route requiring any of `required`?
 * True when the held role outranks or equals at least one required role
 * (role hierarchy — superadmin satisfies an `admin`-gated route).
 */
export function roleSatisfies(held: string, required: readonly UserRole[]): boolean {
  const heldRank = rankOf(held);
  return required.some((r) => heldRank >= ROLE_RANK[r]);
}

/**
 * Requires `req.user`'s role to satisfy one of the given roles by hierarchy.
 * `requireRole('admin')` accepts `admin` and `superadmin`;
 * `requireRole('superadmin')` accepts only `superadmin`. Use after requireAuth.
 */
export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) throw ApiError.unauthorized();
    if (!roleSatisfies(req.user.role, roles)) throw ApiError.forbidden('Insufficient role');
    next();
  };
}
