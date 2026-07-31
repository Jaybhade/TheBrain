import { env } from '../../../config/env.js';
import { logger } from '../../../shared/logger.js';
import type { LlmProvider } from './provider.js';
import { FakeLlmProvider } from './fake.provider.js';
import { ClaudeProvider } from './claude.provider.js';
import { OpenAiLlmProvider } from './openai.provider.js';
import { isLoopbackUrl } from '../embedding/ollama.provider.js';

export type {
  LlmProvider,
  ReconstructEvidence,
  ReconstructMode,
  ReconstructResult,
  TypeClassification,
} from './provider.js';
export {
  parseExtractResponse,
  parseClassifyResponse,
  parseTypeAttrsResponse,
  parseSegmentResponse,
  EXTRACT_SYSTEM_PROMPT,
  CLASSIFY_SYSTEM_PROMPT,
  TYPE_ATTRS_SYSTEM_PROMPT,
  SEGMENT_SYSTEM_PROMPT,
  extractCitedIds,
  formatReconstructEvidence,
  reconstructSystemPrompt,
} from './provider.js';
export { FakeLlmProvider } from './fake.provider.js';
export { ClaudeProvider } from './claude.provider.js';
export { OpenAiLlmProvider, parseRecallResponse } from './openai.provider.js';

const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

/**
 * Select the active Recall LLM provider from env (#5, #48):
 *   - LLM_PROVIDER=fake          → always the deterministic local fake.
 *   - LLM_PROVIDER=claude        → Claude (errors if the key is missing → fake).
 *   - LLM_PROVIDER=openai        → OpenAI (errors if the key is missing → fake).
 *   - unset → infer in order: ANTHROPIC_API_KEY → claude, else OPENAI_API_KEY →
 *     openai, else fake.
 *
 * A real path is selected whenever the matching key exists; with NO key it
 * gracefully falls back to the fake so dev/CI/tests run offline. Built once and
 * logged (provider + model — never the key).
 */
function buildProvider(): LlmProvider {
  const explicit = env.LLM_PROVIDER;

  if (explicit === 'fake') {
    logger.info({ provider: 'fake' }, 'recall LLM provider selected');
    return new FakeLlmProvider();
  }

  // Ollama is opt-in ONLY (never inferred) — it is a local daemon, not a key, so
  // there is nothing to infer from and we must not hijack a dev box running it
  // for something else. Reuses the OpenAI-compatible chat surface; on loopback it
  // is on-box, so `isThirdParty=false` and private memories may be summarized.
  if (explicit === 'ollama') {
    const model = env.OLLAMA_LLM_MODEL;
    const isThirdParty = !isLoopbackUrl(env.OLLAMA_BASE_URL);
    logger.info(
      { provider: 'ollama', model, baseUrl: env.OLLAMA_BASE_URL, isThirdParty },
      'recall LLM provider selected',
    );
    return new OpenAiLlmProvider('ollama', model, {
      baseUrl: env.OLLAMA_BASE_URL,
      isThirdParty,
    });
  }

  // Claude: explicit, or inferred when no provider is forced and its key is set.
  if (explicit === 'claude' || (!explicit && env.ANTHROPIC_API_KEY)) {
    if (env.ANTHROPIC_API_KEY) {
      const model = 'claude-haiku-4-5';
      logger.info({ provider: 'claude', model }, 'recall LLM provider selected');
      return new ClaudeProvider(env.ANTHROPIC_API_KEY);
    }
    logger.warn('LLM_PROVIDER=claude but ANTHROPIC_API_KEY is unset — falling back to fake');
  }

  // OpenAI: explicit, or inferred when no provider is forced and its key is set.
  if (explicit === 'openai' || (!explicit && env.OPENAI_API_KEY)) {
    if (env.OPENAI_API_KEY) {
      const model = env.OPENAI_LLM_MODEL ?? DEFAULT_OPENAI_MODEL;
      logger.info({ provider: 'openai', model }, 'recall LLM provider selected');
      return new OpenAiLlmProvider(env.OPENAI_API_KEY, model);
    }
    logger.warn('LLM_PROVIDER=openai but OPENAI_API_KEY is unset — falling back to fake');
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
