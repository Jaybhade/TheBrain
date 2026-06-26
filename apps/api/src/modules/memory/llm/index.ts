import { env } from '../../../config/env.js';
import { logger } from '../../../shared/logger.js';
import type { LlmProvider } from './provider.js';
import { FakeLlmProvider } from './fake.provider.js';
import { ClaudeProvider } from './claude.provider.js';

export type { LlmProvider } from './provider.js';
export { FakeLlmProvider } from './fake.provider.js';
export { ClaudeProvider } from './claude.provider.js';

/**
 * Select the active Recall LLM provider from env (#5):
 *   - LLM_PROVIDER=fake          → always the deterministic local fake.
 *   - LLM_PROVIDER=claude        → Claude (errors if the key is missing → fake).
 *   - unset → infer: ANTHROPIC_API_KEY present → Claude, else fake.
 *
 * The real path is selected whenever a key exists; with NO key it gracefully
 * falls back to the fake so dev/CI/tests run offline. Built once and logged.
 */
function buildProvider(): LlmProvider {
  const explicit = env.LLM_PROVIDER;

  if (explicit === 'fake') {
    logger.info({ provider: 'fake' }, 'recall LLM provider selected');
    return new FakeLlmProvider();
  }

  if (explicit === 'claude' || (!explicit && env.ANTHROPIC_API_KEY)) {
    if (env.ANTHROPIC_API_KEY) {
      logger.info({ provider: 'claude' }, 'recall LLM provider selected');
      return new ClaudeProvider(env.ANTHROPIC_API_KEY);
    }
    logger.warn('LLM_PROVIDER=claude but ANTHROPIC_API_KEY is unset — falling back to fake');
  }

  logger.info({ provider: 'fake' }, 'recall LLM provider selected (no API key set)');
  return new FakeLlmProvider();
}

let cached: LlmProvider | undefined;

/** The process-wide Recall LLM provider, built (and logged) once on first use. */
export function getLlmProvider(): LlmProvider {
  cached ??= buildProvider();
  return cached;
}
