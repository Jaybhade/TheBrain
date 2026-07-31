import type { EmbeddingProvider } from './provider.js';

/**
 * True when `url`'s host is loopback — i.e. the model runs ON THIS BOX. Only a
 * loopback Ollama may claim `isThirdParty=false`; pointing the base URL at a
 * remote host re-arms the §2.2 privacy fence, so a private memory can never be
 * shipped off-box by moving a URL in `.env` (the M9 failure mode).
 */
export function isLoopbackUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Ollama embeddings via its OpenAI-compatible surface (`POST {baseUrl}/embeddings`).
 * Runs locally, so with a loopback base URL this is NOT third-party and private
 * memories may be embedded (§2.2, §13.7).
 *
 * Unlike OpenAI's v3 models, Ollama cannot truncate to an arbitrary width — the
 * model's native output width IS the vector width. So we never send `dimensions`;
 * instead we VERIFY the returned width matches the pgvector column and fail loudly
 * on a mismatch, rather than writing a malformed vector the DB would reject later.
 * `mxbai-embed-large` is the 1024-d model that matches the schema.
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions: number;
  readonly isThirdParty: boolean;
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(baseUrl: string, dimensions: number, model: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.dimensions = dimensions;
    this.model = model;
    this.isThirdParty = !isLoopbackUrl(baseUrl);
  }

  async embed(texts: string[]): Promise<number[][]> {
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Ollama ignores auth, but its OpenAI shim requires the header to exist.
        authorization: 'Bearer ollama',
      },
      body: JSON.stringify({ input: texts, model: this.model }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Ollama embeddings failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      data?: { embedding: number[]; index: number }[];
    };
    const vectors = (json.data ?? [])
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);

    for (const v of vectors) {
      if (v.length !== this.dimensions) {
        throw new Error(
          `Ollama model '${this.model}' returned ${v.length}-d vectors but the schema expects ` +
            `${this.dimensions}. Pick a model whose native width is ${this.dimensions} ` +
            `(e.g. mxbai-embed-large), or changing EMBEDDING_DIM is an ADR-level decision.`,
        );
      }
    }

    return vectors;
  }
}
