import { Langfuse } from 'langfuse';
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { isLoopbackUrl } from '../../modules/memory/embedding/ollama.provider.js';

/**
 * Langfuse v3 observability seam (#320, stage 2).
 *
 * THREE rules govern everything here, in priority order:
 *
 *  1. OFF BY DEFAULT. With no keys set the client is undefined and every export
 *     is a no-op, so dev/CI/tests neither emit nor need a server — the same
 *     fake-by-default posture as every other external dependency (§2.5).
 *
 *  2. PAYLOADS STAY ON-BOX (§2.2). A trace's input/output are the prompt and
 *     completion — i.e. MEMORY TEXT. They are sent only when the Langfuse host
 *     is loopback. A remote host degrades to METADATA-ONLY (model, class,
 *     token counts, cost, latency) rather than silently shipping memory text
 *     off-box, unless an operator sets LANGFUSE_ALLOW_REMOTE_PAYLOADS as an
 *     explicit, auditable opt-in. Moving a URL in `.env` can never start
 *     exfiltrating content (failure mode M9) — the same gate that gates the
 *     Ollama provider, deliberately reusing `isLoopbackUrl` rather than
 *     re-deriving the rule.
 *
 *  3. FAIL-OPEN, NEVER BLOCKING. Observability must not be able to fail or slow
 *     a capture or a recall. Every call is wrapped so a Langfuse outage, a bad
 *     key, or a serialisation error is swallowed and logged — the same
 *     fire-and-forget contract as `fireCoactivationLog` in memory.service.ts.
 */

let client: Langfuse | undefined;
let initialised = false;

/**
 * The knobs the gating rules read. Injected rather than read from global `env` so
 * the gate can be tested exhaustively and hermetically — the same contract as
 * `resolve(class, keys)` in the model router (#325). Production callers pass
 * nothing and get the validated process env.
 */
export interface TracingConfig {
  readonly baseUrl: string;
  readonly allowRemotePayloads: boolean;
  readonly publicKey?: string;
  readonly secretKey?: string;
}

/** The process-wide config, read fresh per call (env is validated at boot). */
export function tracingConfigFromEnv(): TracingConfig {
  return {
    baseUrl: env.LANGFUSE_BASE_URL,
    allowRemotePayloads: env.LANGFUSE_ALLOW_REMOTE_PAYLOADS,
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
  };
}

/** True when both keys are present — the only way tracing turns on. */
export function isTracingEnabled(cfg: TracingConfig = tracingConfigFromEnv()): boolean {
  return Boolean(cfg.publicKey && cfg.secretKey);
}

/**
 * Whether trace INPUT/OUTPUT payloads may carry content. False → metadata only.
 * Loopback is the safe default; a remote host requires the explicit opt-in.
 */
export function payloadsAllowed(cfg: TracingConfig = tracingConfigFromEnv()): boolean {
  return isLoopbackUrl(cfg.baseUrl) || cfg.allowRemotePayloads;
}

/**
 * Override the client {@link getLangfuse} returns, and return the previous one —
 * the same test-seam shape as `setBudgetTracker` in the model router (#325).
 *
 * Needed because tracing is correctly OFF in tests (no keys → `undefined`), so
 * without a seam there is no way to assert what would have been sent. Pass
 * `undefined` to restore the "tracing disabled" state.
 */
export function setLangfuseClient(next: Langfuse | undefined): Langfuse | undefined {
  const previous = client;
  client = next;
  // Mark as initialised so `getLangfuse` returns the injected client verbatim
  // instead of trying to build a real one from env.
  initialised = true;
  return previous;
}

/** The process-wide client, built once. `undefined` when tracing is off. */
export function getLangfuse(): Langfuse | undefined {
  if (initialised) return client;
  initialised = true;
  if (!isTracingEnabled()) {
    logger.info({ event: 'langfuse.disabled' }, 'Langfuse tracing disabled (no keys set)');
    return undefined;
  }
  try {
    client = new Langfuse({
      publicKey: env.LANGFUSE_PUBLIC_KEY,
      secretKey: env.LANGFUSE_SECRET_KEY,
      baseUrl: env.LANGFUSE_BASE_URL,
    });
    logger.info(
      {
        event: 'langfuse.enabled',
        baseUrl: env.LANGFUSE_BASE_URL,
        payloads: payloadsAllowed() ? 'full' : 'metadata-only',
      },
      'Langfuse tracing enabled',
    );
  } catch (err) {
    // A construction failure must not take the process down.
    logger.error({ err, event: 'langfuse.init-failed' }, 'Langfuse init failed — tracing disabled');
    client = undefined;
  }
  return client;
}

/**
 * Redact a payload down to what is safe to send.
 *
 * `isPrivate` content is redacted UNCONDITIONALLY — even on loopback, even with
 * the remote opt-in. A private memory's text is the one thing that must never
 * be duplicated into another store, and a trace IS another store.
 */
export function safePayload(
  value: unknown,
  opts: { isPrivate?: boolean } = {},
  cfg: TracingConfig = tracingConfigFromEnv(),
): unknown {
  if (opts.isPrivate) return { redacted: 'private-memory' };
  if (!payloadsAllowed(cfg)) return { redacted: 'remote-host' };
  return value;
}

/**
 * Run `fn` and swallow anything it throws. The ONLY way this module should ever
 * touch a request path — an observability bug must never surface to a user.
 */
export function safely(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    logger.error({ err, event: 'langfuse.emit-failed' }, 'Langfuse emit failed (ignored)');
  }
}

/**
 * Flush buffered events. Call on shutdown so a short-lived process does not drop
 * its traces. Never throws and never blocks longer than the SDK's own timeout.
 */
export async function shutdownLangfuse(): Promise<void> {
  if (!client) return;
  try {
    await client.shutdownAsync();
  } catch (err) {
    logger.error({ err, event: 'langfuse.shutdown-failed' }, 'Langfuse shutdown failed (ignored)');
  }
}
