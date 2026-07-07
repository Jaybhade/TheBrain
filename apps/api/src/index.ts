import { createApp } from './app.js';
import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { startEncodeWorker, stopEncodeQueue } from './modules/memory/encode-queue.js';
import {
  startHeatRecomputeWorker,
  stopHeatRecomputeQueue,
} from './modules/memory/heat-recompute-queue.js';
import {
  startConsolidationWorker,
  stopConsolidationQueue,
} from './modules/memory/consolidation-queue.js';
import { startPurgeWorker, stopPurgeQueue } from './modules/memory/purge-queue.js';
import {
  startEncoderBackfillWorker,
  stopEncoderBackfillQueue,
} from './modules/memory/encoder-backfill-queue.js';
import {
  startDeadlineRampWorker,
  startDigestWorker,
  startRemindersWorker,
} from './modules/notifications/index.js';
import { logger } from './shared/logger.js';

await runMigrations();

// Start the durable encode worker (#49) so this process drains the pg-boss
// queues. pg-boss creates its own `pgboss` schema on first start. Jobs enqueued
// by capture survive restarts/crashes and are retried with backoff.
await startEncodeWorker();

// Start the durable reminders worker (#9) — reuses the same pg-boss instance.
// Delayed reminder jobs persist in Postgres and fire (push notification) when due.
await startRemindersWorker();

// Start the deadline-decay ramp worker (#119, ADR-0004 §07.4) — drains the
// escalating [7d,1d,3h,30m] lead jobs a far-out deadline arms, each firing at its
// ramped urgency through the #115 triage scorer. Shares the reminders pg-boss.
await startDeadlineRampWorker();

// Start the durable digest-flush worker (#118) — drains the token-bucket
// overflow sink (#117) and delivers ONE coalesced ping per user at 08:30 local.
await startDigestWorker();

// Start the audited soft-delete purge worker (#111) — the ONLY path that may
// hard-delete a memory, and only past the retention window. Scheduled via
// pg-boss cron (`PURGE_SCHEDULE_CRON`); each run removes past-retention
// tombstones and logs the count + ids it purged.
await startPurgeWorker();

// Start the scheduled heat recompute + re-tier worker (#132, ADR-0003 §06.4) —
// the demotion half of "slow forgetting": recomputes heat for stale objects and
// re-tiers anything that crossed a band, so untouched memories cool and demote
// on their own. Scheduled via pg-boss cron (`HEAT_RECOMPUTE_SCHEDULE_CRON`).
await startHeatRecomputeWorker();

// Start the nightly consolidation worker (#197, ADR-0008 §08.3) — the per-user
// nightly workflow (J1–J6, resumable, idempotent on `(user, night)`) that turns
// the day's captures into durable structure. Scheduled via pg-boss cron
// (`CONSOLIDATION_SCHEDULE_CRON`); each tick enqueues the users at ~03:00 local.
await startConsolidationWorker();

// Start the versioned re-encode backfill worker (#103, §04) — when the deployed
// CURRENT_ENCODER_VERSION moves ahead of the corpus, this re-runs the encode
// pipeline over `encoder_version < current` rows so a classifier/summary
// improvement propagates across existing memories. Reversible (appends provenance,
// never destroys v1). Scheduled via pg-boss cron (`ENCODER_BACKFILL_SCHEDULE_CRON`).
await startEncoderBackfillWorker();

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
      // Stop both pg-boss instances (drain workers, close pools) before exiting.
      Promise.allSettled([
        stopEncodeQueue(),
        stopPurgeQueue(),
        stopHeatRecomputeQueue(),
        stopConsolidationQueue(),
        stopEncoderBackfillQueue(),
      ]).finally(() => process.exit(0));
    });
  });
}
