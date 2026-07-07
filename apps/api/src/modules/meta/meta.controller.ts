import type { Request, Response } from 'express';
import { ok } from '../../shared/http/respond.js';
import { metaService } from './meta.service.js';

export const metaController = {
  /**
   * GET /meta/client-config (#263, extended #264) — client bootstrap. Always returns
   * the two mobile version-gate floors. The route uses `optionalAuth`, so when a
   * valid Bearer token was supplied `req.user` is set and the payload additionally
   * carries that user's evaluated feature-flag snapshot (bucketing resolved
   * server-side). An anonymous caller gets the floors and no `flags` field — the
   * endpoint stays reachable by a blocked/logged-out client.
   */
  async clientConfig(req: Request, res: Response) {
    return ok(res, await metaService.getClientConfig(req.user?.sub ?? null));
  },
};
