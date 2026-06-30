import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider } from './embedding/provider.js';
import { embedForEncode } from './encode-queue.js';

/**
 * Privacy fence for third-party embedding (#112, §11/§12, ADR-0003).
 *
 * The invariant: a private memory's text MUST NEVER be sent to a third-party
 * embedding API. `embedForEncode` is the single choke point the encoder uses, so
 * this test fails the moment a third-party provider's `embed` could receive a
 * private memory — which is exactly the regression #76/#112 asks for. Pure: no
 * DB, no network — a spy provider records every text it is asked to embed.
 */

/** A provider that records every batch it is asked to embed. */
function spyProvider(isThirdParty: boolean): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    dimensions: 8,
    isThirdParty,
    async embed(texts: string[]): Promise<number[][]> {
      calls.push(texts);
      return texts.map(() => new Array(8).fill(0.125));
    },
    calls,
  };
}

describe('embedForEncode — privacy fence (#112)', () => {
  it('NEVER sends a private memory to a third-party embedder (and skips persisting)', async () => {
    const provider = spyProvider(true); // e.g. Voyage / OpenAI
    const vector = await embedForEncode(provider, { isPrivate: true, text: 'my secret thought' });

    // The whole point: the third-party API saw nothing, and there is no vector
    // to persist (the row stays recallable via the keyword/FTS doorway instead).
    expect(provider.calls).toEqual([]);
    expect(vector).toBeNull();
  });

  it('embeds a PUBLIC memory with a third-party provider as normal', async () => {
    const provider = spyProvider(true);
    const vector = await embedForEncode(provider, { isPrivate: false, text: 'shareable note' });

    expect(provider.calls).toEqual([['shareable note']]);
    expect(vector).toHaveLength(8);
  });

  it('a LOCAL provider (the fake) may embed a private memory — it never leaves the box', async () => {
    const provider = spyProvider(false); // in-process fake
    const vector = await embedForEncode(provider, { isPrivate: true, text: 'private but local' });

    expect(provider.calls).toEqual([['private but local']]);
    expect(vector).toHaveLength(8);
  });
});
