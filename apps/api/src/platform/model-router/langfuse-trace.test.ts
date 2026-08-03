import type { Langfuse } from 'langfuse';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLangfuseClient } from '../observability/langfuse.js';
import { complete } from './index.js';

/**
 * #325 — the spy-provider half of the §2.2 proof for Langfuse tracing (#320
 * stage 2). The unit tests in `observability/langfuse.test.ts` prove the gating
 * FUNCTIONS behave; these prove the routed `complete()` path actually applies
 * them, and that a broken Langfuse can never break a recall.
 *
 * Hermetic: `keys: {}` forces the deterministic FAKE provider, so nothing here
 * touches the network. The Langfuse client is a spy injected through the module's
 * test seam — tracing is otherwise (correctly) off in tests.
 */

/** Everything the spy was handed, so a test can search it for leaked content. */
interface Captured {
  traces: unknown[];
  generations: unknown[];
}

function spyClient(opts: { throwOnTrace?: boolean } = {}): {
  client: Langfuse;
  captured: Captured;
} {
  const captured: Captured = { traces: [], generations: [] };
  const client = {
    trace: (body: unknown) => {
      if (opts.throwOnTrace) throw new Error('langfuse is down');
      captured.traces.push(body);
      return {
        generation: (genBody: unknown) => {
          captured.generations.push(genBody);
          return {};
        },
      };
    },
  } as unknown as Langfuse;
  return { client, captured };
}

/** Every string the spy received, flattened — what "reached Langfuse" means. */
const everythingSent = (captured: Captured): string =>
  JSON.stringify([...captured.traces, ...captured.generations]);

const PRIVATE_TEXT = 'my HIV test result came back positive';
const PUBLIC_TEXT = 'the standup moved to 9:30';

afterEach(() => {
  setLangfuseClient(undefined);
  vi.restoreAllMocks();
});

describe('AC3: private memory text never reaches the Langfuse client', () => {
  it('redacts input AND output when the routed call is marked private', async () => {
    const { client, captured } = spyClient();
    setLangfuseClient(client);

    await complete(
      {
        class: 'fast',
        query: 'what did the clinic say?',
        contexts: [{ id: 'm1', text: PRIVATE_TEXT }],
        isPrivate: true,
      },
      {},
    );

    // The spy must have been called — otherwise this test proves nothing.
    expect(captured.traces).toHaveLength(1);
    expect(captured.generations).toHaveLength(1);

    const sent = everythingSent(captured);
    expect(sent).not.toContain('HIV');
    expect(sent).not.toContain(PRIVATE_TEXT);
    expect(sent).toContain('private-memory');
  });

  it('redacts the private prompt even though the host is loopback', async () => {
    // Loopback normally ALLOWS payloads; `isPrivate` must override that.
    const { client, captured } = spyClient();
    setLangfuseClient(client);

    await complete(
      {
        class: 'fast',
        query: 'clinic',
        contexts: [{ id: 'm1', text: PRIVATE_TEXT }],
        isPrivate: true,
      },
      {},
    );

    expect(everythingSent(captured)).not.toContain('HIV');
  });

  it('still traces non-private content, so the redaction is not vacuous', async () => {
    // If the spy saw nothing either way, the assertions above would be worthless.
    const { client, captured } = spyClient();
    setLangfuseClient(client);

    await complete(
      { class: 'fast', query: 'when is standup?', contexts: [{ id: 'm1', text: PUBLIC_TEXT }] },
      {},
    );

    expect(everythingSent(captured)).toContain('standup');
  });
});

describe('AC4: tracing is fail-open', () => {
  it('a throwing Langfuse client does not fail or reject the LLM call', async () => {
    const { client } = spyClient({ throwOnTrace: true });
    setLangfuseClient(client);

    const result = await complete(
      { class: 'fast', query: 'when is standup?', contexts: [{ id: 'm1', text: PUBLIC_TEXT }] },
      {},
    );

    // The answer still comes back — observability cannot break a recall.
    expect(result.answer).toBeTypeOf('string');
    expect(result.answer.length).toBeGreaterThan(0);
  });

  it('swallows the trace error rather than propagating it', async () => {
    const { client } = spyClient({ throwOnTrace: true });
    setLangfuseClient(client);

    await expect(
      complete({ class: 'fast', query: 'q', contexts: [{ id: 'm1', text: PUBLIC_TEXT }] }, {}),
    ).resolves.toBeDefined();
  });

  it('is a no-op when tracing is disabled (no client)', async () => {
    setLangfuseClient(undefined);

    const result = await complete(
      { class: 'fast', query: 'when is standup?', contexts: [{ id: 'm1', text: PUBLIC_TEXT }] },
      {},
    );

    expect(result.answer).toBeTypeOf('string');
  });
});
