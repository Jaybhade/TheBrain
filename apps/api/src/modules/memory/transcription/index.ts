import { env } from '../../../config/env.js';
import { logger } from '../../../shared/logger.js';
import type { TranscriptionProvider } from './provider.js';
import { FakeTranscriptionProvider } from './fake.provider.js';
import { GroqTranscriptionProvider } from './groq.provider.js';

export type { TranscriptionProvider } from './provider.js';
export { FakeTranscriptionProvider } from './fake.provider.js';
export { GroqTranscriptionProvider } from './groq.provider.js';

/**
 * Select the active transcription provider from env (#6):
 *   - TRANSCRIPTION_PROVIDER=fake         → always the deterministic local fake.
 *   - TRANSCRIPTION_PROVIDER=groq         → Groq Whisper-large-v3 (errors if key missing).
 *   - unset → infer: GROQ_API_KEY present → groq, else fake.
 *
 * The real path is selected whenever a key exists; with NO key it gracefully
 * falls back to the fake so dev/CI/tests run offline. Built once and logged.
 */
function buildProvider(): TranscriptionProvider {
  const explicit = env.TRANSCRIPTION_PROVIDER;

  if (explicit === 'fake') {
    logger.info({ provider: 'fake' }, 'transcription provider selected');
    return new FakeTranscriptionProvider();
  }

  if (explicit === 'groq' || (!explicit && env.GROQ_API_KEY)) {
    if (env.GROQ_API_KEY) {
      logger.info({ provider: 'groq' }, 'transcription provider selected');
      return new GroqTranscriptionProvider(env.GROQ_API_KEY);
    }
    logger.warn('TRANSCRIPTION_PROVIDER=groq but GROQ_API_KEY is unset — falling back to fake');
  }

  logger.info({ provider: 'fake' }, 'transcription provider selected (no API key set)');
  return new FakeTranscriptionProvider();
}

let cached: TranscriptionProvider | undefined;

/** The process-wide transcription provider, built (and logged) once on first use. */
export function getTranscriptionProvider(): TranscriptionProvider {
  cached ??= buildProvider();
  return cached;
}
