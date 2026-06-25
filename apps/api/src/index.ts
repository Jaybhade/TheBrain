import { createApp } from './app.js';
import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { logger } from './shared/logger.js';

await runMigrations();

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`🧠 TheBrain API listening on http://localhost:${env.PORT}/api`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    server.close(() => process.exit(0));
  });
}
