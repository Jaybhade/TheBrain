import { Router } from 'express';
import { optionalAuth } from '../auth/index.js';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { FixedWindowRateLimiter, rateLimit } from '../../shared/middleware/rate-limit.js';
import { metaController } from './meta.controller.js';

export const metaRouter: Router = Router();

/**
 * The `meta` module (#263, epic #90) is DELIBERATELY PUBLIC — it is mounted in
 * `app.ts` OUTSIDE `requireAuth`. A client below the hard version floor (or simply
 * logged out) must be able to learn it needs to update BEFORE it can authenticate,
 * so `GET /meta/client-config` works with NO session and always returns the version
 * floors (nothing user-specific).
 *
 * `optionalAuth` (#264) attaches `req.user` when a valid Bearer token IS supplied,
 * so an authenticated caller additionally receives their evaluated feature-flag
 * snapshot (bucketing resolved server-side). A missing/invalid token stays anonymous
 * — the endpoint never fails closed on auth, preserving the logged-out version gate.
 *
 * Because it is (optionally) unauthenticated it is rate-limited by client IP (a
 * fixed 60/min window) to blunt abuse of an open endpoint. The payload is small and
 * cacheable; a normal client hits this once per launch.
 */
const clientConfigLimiter = new FixedWindowRateLimiter(60, 60_000);

metaRouter.get(
  '/client-config',
  rateLimit(clientConfigLimiter, (req) => req.ip ?? 'unknown'),
  optionalAuth,
  asyncHandler(metaController.clientConfig),
);
