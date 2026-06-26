import type { AppModule } from '../../shared/module.js';
import { adminRouter } from './admin.routes.js';

export const adminModule: AppModule = {
  name: 'admin',
  basePath: '/admin',
  router: adminRouter,
};
