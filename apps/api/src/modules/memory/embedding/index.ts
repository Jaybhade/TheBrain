import { env } from '../../../config/env.js';
import { logger } from '../../../shared/logger.js';
import type { EmbeddingProvider } from './provider.js';
import { FakeEmbeddingProvider } from './fake.provider.js';
import { VoyageProvider } from './voyage.provider.js';
import { OpenAIProvider } from './openai.provider.js';

export type { EmbeddingProvider } from './provider.js';
export { FakeEmbeddingProvider } from './fake.provider.js';
export { VoyageProvider } from './voyage.provider.js';
export { OpenAIProvider } from './openai.provider.js';

/**
 * Select the active embedding provider from env (#4):
 *   - EMBEDDING_PROVIDER=fake             → always the deterministic local fake.
 *   - EMBEDDING_PROVIDER=voyage|openai    → that real provider (errors if its key is missing).
 *   - unset → infer: VOYAGE_API_KEY wins, else OPENAI_API_KEY, else fake.
 *
 * The real path is selected whenever a key exists; with NO key it gracefully
 * falls back to the fake so dev/CI/tests run offline. Built once and logged.
 */
function buildProvider(): EmbeddingProvider {
  const dim = env.EMBEDDING_DIM;
  const explicit = env.EMBEDDING_PROVIDER;

  if (explicit === 'fake') {
    logger.info({ provider: 'fake', dimensions: dim }, 'embedding provider selected');
    return new FakeEmbeddingProvider(dim);
  }

  if (explicit === 'voyage' || (!explicit && env.VOYAGE_API_KEY)) {
    if (env.VOYAGE_API_KEY) {
      logger.info({ provider: 'voyage', dimensions: dim }, 'embedding provider selected');
      return new VoyageProvider(env.VOYAGE_API_KEY, dim);
    }
    logger.warn('EMBEDDING_PROVIDER=voyage but VOYAGE_API_KEY is unset — falling back to fake');
  }

  if (explicit === 'openai' || (!explicit && env.OPENAI_API_KEY)) {
    if (env.OPENAI_API_KEY) {
      logger.info({ provider: 'openai', dimensions: dim }, 'embedding provider selected');
      return new OpenAIProvider(env.OPENAI_API_KEY, dim);
    }
    logger.warn('EMBEDDING_PROVIDER=openai but OPENAI_API_KEY is unset — falling back to fake');
  }

  logger.info({ provider: 'fake', dimensions: dim }, 'embedding provider selected (no API key set)');
  return new FakeEmbeddingProvider(dim);
}

let cached: EmbeddingProvider | undefined;

/** The process-wide embedding provider, built (and logged) once on first use. */
export function getEmbeddingProvider(): EmbeddingProvider {
  cached ??= buildProvider();
  return cached;
}
