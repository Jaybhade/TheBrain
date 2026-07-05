import { env } from '../../../config/env.js';
import { logger } from '../../../shared/logger.js';
import type { RerankProvider } from './provider.js';
import { FakeRerankProvider } from './fake.provider.js';
import { VoyageRerankProvider } from './voyage.provider.js';

export type { RerankProvider, RerankDoc, RerankScore } from './provider.js';
export { FakeRerankProvider } from './fake.provider.js';
export { VoyageRerankProvider } from './voyage.provider.js';

/**
 * Select the active reranker (#142, §05.4):
 *   - RERANK_PROVIDER=fake            → always the deterministic local fake.
 *   - RERANK_PROVIDER=voyage          → Voyage rerank-2 (errors if its key is missing).
 *   - unset → infer: VOYAGE_API_KEY present ⇒ Voyage, else fake.
 *
 * The hosted path is selected only when a key exists; with NO key it gracefully
 * falls back to the fake so dev/CI/tests run offline and the RRF + δ·heat
 * baseline still produces a sane order. Built once and logged. Mirrors
 * `getEmbeddingProvider` (#4).
 */
function buildProvider(): RerankProvider {
  const explicit = env.RERANK_PROVIDER;

  if (explicit === 'fake') {
    logger.info({ provider: 'fake' }, 'rerank provider selected');
    return new FakeRerankProvider();
  }

  if (explicit === 'voyage' || (!explicit && env.VOYAGE_API_KEY)) {
    if (env.VOYAGE_API_KEY) {
      logger.info({ provider: 'voyage' }, 'rerank provider selected');
      return new VoyageRerankProvider(env.VOYAGE_API_KEY);
    }
    logger.warn('RERANK_PROVIDER=voyage but VOYAGE_API_KEY is unset — falling back to fake');
  }

  logger.info({ provider: 'fake' }, 'rerank provider selected (no API key set)');
  return new FakeRerankProvider();
}

let cached: RerankProvider | undefined;

/** The process-wide reranker, built (and logged) once on first use. */
export function getRerankProvider(): RerankProvider {
  cached ??= buildProvider();
  return cached;
}
