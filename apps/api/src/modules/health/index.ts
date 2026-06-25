import { Router } from 'express';
import type { AppModule } from '../../shared/module.js';
import { ok } from '../../shared/http/respond.js';

const healthRouter: Router = Router();

healthRouter.get('/', (_req, res) => {
  ok(res, { status: 'ok', uptime: process.uptime() });
});

export const healthModule: AppModule = {
  name: 'health',
  basePath: '/health',
  router: healthRouter,
};
