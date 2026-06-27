import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { logger } from './shared/logger.js';
import type { AppModule } from './shared/module.js';
import { errorHandler, notFoundHandler } from './shared/middleware/error-handler.js';
import { authModule } from './modules/auth/index.js';
import { memoryModule } from './modules/memory/index.js';
import { notificationsModule } from './modules/notifications/index.js';
import { healthModule } from './modules/health/index.js';
import { adminModule } from './modules/admin/index.js';

/** The ordered list of feature modules that make up the monolith. */
const modules: AppModule[] = [
  healthModule,
  authModule,
  memoryModule,
  notificationsModule,
  adminModule,
];

const API_PREFIX = '/api';

/** Builds the Express app: global middleware, then every module mounted under /api. */
export function createApp(): Express {
  const app = express();

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN.split(',').map((o) => o.trim()) }));
  app.use(express.json({ limit: '1mb' }));
  app.use(pinoHttp({ logger }));

  for (const mod of modules) {
    app.use(`${API_PREFIX}${mod.basePath}`, mod.router);
    logger.debug({ module: mod.name, path: `${API_PREFIX}${mod.basePath}` }, 'module mounted');
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export { modules };
