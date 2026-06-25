import type { NextFunction, Request, Response } from 'express';
import type { UserRole } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { authService } from './auth.service.js';

/** Requires a valid Bearer access token; attaches `req.user`. */
export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw ApiError.unauthorized('Missing bearer token');
  }
  const token = header.slice('Bearer '.length);
  req.user = authService.verifyAccessToken(token);
  next();
}

/** Requires `req.user` to hold one of the given roles. Use after requireAuth. */
export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) throw ApiError.unauthorized();
    if (!roles.includes(req.user.role)) throw ApiError.forbidden('Insufficient role');
    next();
  };
}
