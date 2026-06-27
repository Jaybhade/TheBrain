import { env } from '../../../config/env.js';
import { logger } from '../../../shared/logger.js';
import type { PushSender } from './provider.js';
import { FakePushSender } from './fake.sender.js';
import { ExpoPushSender } from './expo.sender.js';

export type { PushMessage, PushResult, PushSender } from './provider.js';
export { FakePushSender } from './fake.sender.js';
export type { RecordedPush } from './fake.sender.js';
export { ExpoPushSender } from './expo.sender.js';

/**
 * Select the active push sender from env (#9):
 *   - PUSH_PROVIDER=fake → always the deterministic, network-free fake.
 *   - PUSH_PROVIDER=expo → the real Expo sender.
 *   - unset → infer: an EXPO_ACCESS_TOKEN present → expo, else fake.
 *
 * The fake is the default whenever push isn't configured, so dev/CI/tests run
 * offline and reproducibly. Built once and logged so the fake's in-process send
 * log is a stable singleton the integration test can read back.
 */
function buildSender(): PushSender {
  const explicit = env.PUSH_PROVIDER;

  if (explicit === 'expo' || (!explicit && env.EXPO_ACCESS_TOKEN)) {
    logger.info({ provider: 'expo' }, 'push sender selected');
    return new ExpoPushSender(env.EXPO_ACCESS_TOKEN);
  }

  logger.info({ provider: 'fake' }, 'push sender selected (push not configured)');
  return new FakePushSender();
}

let cached: PushSender | undefined;

/** The process-wide push sender, built (and logged) once on first use. */
export function getPushSender(): PushSender {
  cached ??= buildSender();
  return cached;
}
