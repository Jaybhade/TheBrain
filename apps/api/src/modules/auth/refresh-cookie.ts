import type { CookieOptions, Response } from 'express';
import { env } from '../../config/env.js';

/**
 * The httpOnly refresh-token cookie used by the browser admin (#51). Mobile does
 * NOT use cookies — it reads the refresh token from the JSON body and stores it
 * in expo-secure-store — so cookies are purely additive here.
 *
 * Attributes:
 *  - httpOnly: not readable from JS, so an XSS payload can't exfiltrate it.
 *  - sameSite 'lax': sent on top-level navigations + same-site requests; the
 *    admin calls the API cross-origin with `credentials: 'include'`, which CORS
 *    `credentials: true` permits.
 *  - path '/api/auth': the cookie only rides along to the auth endpoints.
 *  - secure: only over HTTPS in production; off in dev so http://localhost works.
 */
export const REFRESH_COOKIE_NAME = 'refreshToken';
export const REFRESH_COOKIE_PATH = '/api/auth';

function baseCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: REFRESH_COOKIE_PATH,
    secure: env.NODE_ENV === 'production',
  };
}

/** Set the refresh-token cookie on a login/register/refresh response. */
export function setRefreshCookie(res: Response, refreshToken: string): void {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    ...baseCookieOptions(),
    maxAge: env.JWT_REFRESH_TTL * 1000,
  });
}

/** Clear the refresh-token cookie on logout (path must match to actually clear). */
export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE_NAME, baseCookieOptions());
}
