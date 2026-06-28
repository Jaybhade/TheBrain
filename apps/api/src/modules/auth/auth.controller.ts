import type { Request, Response } from 'express';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { authService } from './auth.service.js';
import {
  REFRESH_COOKIE_NAME,
  clearRefreshCookie,
  setRefreshCookie,
} from './refresh-cookie.js';

/**
 * Resolve the refresh token from the httpOnly cookie (browser admin, #51) when
 * present, else fall back to the JSON body (mobile, expo-secure-store). The
 * cookie wins so a stale body token can't shadow the live session.
 */
function readRefreshToken(req: Request): string {
  const fromCookie = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE_NAME];
  const token = fromCookie ?? (req.body?.refreshToken as string | undefined);
  if (!token) throw ApiError.unauthorized('Missing refresh token');
  return token;
}

export const authController = {
  async register(req: Request, res: Response) {
    const result = await authService.register(req.body);
    setRefreshCookie(res, result.tokens.refreshToken);
    return ok(res, result, 201);
  },

  async login(req: Request, res: Response) {
    const result = await authService.login(req.body);
    setRefreshCookie(res, result.tokens.refreshToken);
    return ok(res, result);
  },

  async refresh(req: Request, res: Response) {
    const result = await authService.refresh(readRefreshToken(req));
    setRefreshCookie(res, result.tokens.refreshToken);
    return ok(res, result);
  },

  async logout(req: Request, res: Response) {
    const fromCookie = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE_NAME];
    const token = fromCookie ?? (req.body?.refreshToken as string | undefined);
    if (token) await authService.logout(token);
    clearRefreshCookie(res);
    return ok(res, { success: true });
  },

  async me(req: Request, res: Response) {
    if (!req.user) throw ApiError.unauthorized();
    const user = await authService.me(req.user.sub);
    return ok(res, user);
  },
};
