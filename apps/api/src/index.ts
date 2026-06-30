import { createApp } from './app.js';
import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { startEncodeWorker, stopEncodeQueue } from './modules/memory/encode-queue.js';
import { startPurgeWorker } from './modules/memory/purge-queue.js';
import { startRemindersWorker } from './modules/notifications/index.js';
import { logger } from './shared/logger.js';

await runMigrations();

// Start the durable encode worker (#49) so this process drains the pg-boss
// queues. pg-boss creates its own `pgboss` schema on first start. Jobs enqueued
// by capture survive restarts/crashes and are retried with backoff.
await startEncodeWorker();

// Start the durable reminders worker (#9) — reuses the same pg-boss instance.
// Delayed reminder jobs persist in Postgres and fire (push notification) when due.
await startRemindersWorker();

// Start the audited purge worker (#111) — the only path that hard-deletes, and
// only tombstones past the retention window. Self-reschedules off the request path.
await startPurgeWorker();

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`🧠 TheBrain API listening on http://localhost:${env.PORT}/api`);
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down`);
    server.close(() => {
      // Stop pg-boss (drains workers, closes its pool) before exiting.
      stopEncodeQueue().finally(() => process.exit(0));
    });
  });
}
