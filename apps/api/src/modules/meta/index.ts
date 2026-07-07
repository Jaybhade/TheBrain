/**
 * `meta` module (#263, epic #90). The UNAUTHENTICATED client-bootstrap surface:
 * `GET /meta/client-config` returns the minimal, non-user-specific payload a mobile
 * client needs before (or without) a session — currently the two version-gate floors
 * (min supported + recommended), read from the #254 runtime-config allowlist. #264
 * will extend the payload with a feature-flag snapshot. Mounted OUTSIDE `requireAuth`.
 */
import type { AppModule } from '../../shared/module.js';
import { metaRouter } from './meta.routes.js';

export const metaModule: AppModule = {
  name: 'meta',
  basePath: '/meta',
  router: metaRouter,
};
