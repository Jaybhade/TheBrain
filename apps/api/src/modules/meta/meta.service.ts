import type { ClientConfigResponse } from '@thebrain/types';
import { configService } from '../../platform/config/index.js';

/**
 * The `meta` module's read side (#263). Assembles the minimal, UNAUTHENTICATED
 * client bootstrap payload from the runtime-config allowlist (#254) — the two
 * mobile version-gate floors. `now` is injected so the config-service TTL is
 * deterministic under test (M10); it defaults to the real clock for the route.
 *
 * NOTHING user-specific is read here — the payload is identical for every caller,
 * which is exactly why the route can be public.
 */
async function getClientConfig(now: Date = new Date()): Promise<ClientConfigResponse> {
  const [minSupportedVersion, recommendedVersion] = await Promise.all([
    configService.get('app.minSupportedVersion', now),
    configService.get('app.recommendedVersion', now),
  ]);
  return { minSupportedVersion, recommendedVersion };
}

export const metaService = {
  getClientConfig,
};
