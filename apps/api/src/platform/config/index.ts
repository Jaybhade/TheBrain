/**
 * DB-backed runtime config (#254, epic #90). The operator-tunable system knobs
 * — a small allowlist (recall confidence bands, notification token bucket,
 * default quiet-hours) whose DB value overrides the code default, cached in
 * process with a short TTL. The allowlist + per-key zod schemas + defaults live
 * in `@thebrain/types` (`CONFIG_REGISTRY`); this platform module is the read/
 * write service and its single DB repository.
 */
export { configService, CONFIG_CACHE_TTL_MS } from './config.service.js';
export { configRepository } from './config.repository.js';
