import type { AppModule } from '../../shared/module.js';
import { authRouter } from './auth.routes.js';

export const authModule: AppModule = {
  name: 'auth',
  basePath: '/auth',
  router: authRouter,
};

export { requireAuth, requireRole } from './auth.middleware.js';
