import type { ClientConfigResponse } from '@thebrain/types';
import { configService } from '../../platform/config/index.js';
import { flagsService } from '../../platform/flags/index.js';

/**
 * The `meta` module's read side (#263, extended #264). Assembles the client
 * bootstrap payload from the runtime-config allowlist (#254) — the two mobile
 * version-gate floors — PLUS, when a caller is authenticated, that user's evaluated
 * feature-flag snapshot (#264). `now` is injected so the config/flags TTLs are
 * deterministic under test (M10); it defaults to the real clock for the route.
 *
 * The VERSION FLOORS are user-agnostic — identical for every caller — which is why
 * the route can stay reachable WITHOUT a session (a blocked/logged-out client must
 * fetch it). The FLAG SNAPSHOT is per-user, so it is included ONLY when `userId` is
 * present (a valid Bearer token was supplied): bucketing is resolved SERVER-SIDE
 * here and only the resolved values ship out — the rollout %/allowlist never leaves
 * the box (#264 step 4). An anonymous caller gets the floors and no `flags` field.
 */
async function getClientConfig(userId: string | null = null, now: Date = new Date()): Promise<ClientConfigResponse> {
  const [minSupportedVersion, recommendedVersion, flags] = await Promise.all([
    configService.get('app.minSupportedVersion', now),
    configService.get('app.recommendedVersion', now),
    userId ? flagsService.snapshot(userId, now) : Promise.resolve(undefined),
  ]);
  return { minSupportedVersion, recommendedVersion, ...(flags ? { flags } : {}) };
}

export const metaService = {
  getClientConfig,
};
