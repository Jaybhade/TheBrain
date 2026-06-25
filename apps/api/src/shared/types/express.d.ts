import type { JwtPayload } from '@thebrain/types';

/**
 * Augments Express' Request with the authenticated principal set by the
 * auth module's `requireAuth` middleware.
 */
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

export {};
