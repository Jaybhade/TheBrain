/**
 * Feature flags + A/B experiments (#264, epic #90). DB-backed, operator-managed
 * boolean/variant flags with targeting (allowlist or % rollout via STABLE per-user
 * bucketing), server/client evaluation, and exposure logging so an A/B is readable.
 * DISTINCT from runtime config (#254): config is one value for the system, a flag is
 * per-user variance by design. The pure evaluation math lives in `@thebrain/core`
 * (`evaluateFlag`); this platform module is the read/write service + its DB repository.
 */
export { flagsService, FLAGS_CACHE_TTL_MS } from './flags.service.js';
export { flagsRepository } from './flags.repository.js';
