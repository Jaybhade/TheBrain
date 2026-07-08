import express, { type Express } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { logger } from './shared/logger.js';
import type { AppModule } from './shared/module.js';
import { errorHandler, notFoundHandler } from './shared/middleware/error-handler.js';
import { generateOpenApiSpec } from './openapi.js';
import { authModule } from './modules/auth/index.js';
import { memoryModule } from './modules/memory/index.js';
import { notificationsModule } from './modules/notifications/index.js';
import { healthModule } from './modules/health/index.js';
import { metaModule } from './modules/meta/index.js';
import { adminModule } from './modules/admin/index.js';

/** The ordered list of feature modules that make up the monolith. */
const modules: AppModule[] = [
  healthModule,
  // `meta` is intentionally public (no requireAuth) — the version gate must be
  // reachable by a client that cannot yet log in (#263).
  metaModule,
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
  // Credentialed CORS: the admin sends `credentials: 'include'` so the httpOnly
  // refresh cookie rides along on cross-origin auth calls (localhost:3000 ↔
  // :4000). A credentialed request cannot use a wildcard origin, so the origin
  // is the concrete value(s) from CORS_ORIGIN.
  app.use(
    cors({
      origin: env.CORS_ORIGIN.split(',').map((o) => o.trim()),
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(pinoHttp({ logger }));

  for (const mod of modules) {
    app.use(`${API_PREFIX}${mod.basePath}`, mod.router);
    logger.debug({ module: mod.name, path: `${API_PREFIX}${mod.basePath}` }, 'module mounted');
  }

  // API docs (#64). Generated from the `@thebrain/types` Zod schemas — the
  // single source of truth — via zod 4's native `z.toJSONSchema()`. Mounted
  // DELIBERATELY OUTSIDE `requireAuth`: the docs expose endpoint *shapes*, not
  // user data, and are useful to mobile devs who cannot yet authenticate. If a
  // future policy needs them gated, wrap these two routes in an auth guard (or
  // a config flag) — the generator itself has no auth coupling.
  const openApiSpec = generateOpenApiSpec();
  app.get('/api-docs.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export { modules };
