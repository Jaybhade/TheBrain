import type { Request, Response } from 'express';
import { ok } from '../../shared/http/respond.js';
import { metaService } from './meta.service.js';

export const metaController = {
  /**
   * GET /meta/client-config (#263) — UNAUTHENTICATED client bootstrap. Returns the
   * two mobile version-gate floors and nothing else. No `req.user`: the route is
   * mounted OUTSIDE `requireAuth` so a blocked/logged-out client can still fetch it.
   */
  async clientConfig(_req: Request, res: Response) {
    return ok(res, await metaService.getClientConfig());
  },
};
