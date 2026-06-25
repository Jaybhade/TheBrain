import type { AppModule } from '../../shared/module.js';
import { memoryRouter } from './memory.routes.js';

export const memoryModule: AppModule = {
  name: 'memory',
  basePath: '/memory',
  router: memoryRouter,
};
