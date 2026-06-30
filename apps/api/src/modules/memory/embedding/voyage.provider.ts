import type { EmbeddingProvider } from './provider.js';

const VOYAGE_URL = 'https://api.voyageai.com/v1/embeddings';

/**
 * Voyage AI embeddings (default real provider). Uses `voyage-3` (1024-dim) via
 * global `fetch` — no SDK dependency. Key from `env.VOYAGE_API_KEY`.
 * Selected by the factory only when a key is present; absent → fake fallback.
 */
export class VoyageProvider implements EmbeddingProvider {
  readonly dimensions: number;
  /** Sends text to Voyage's API — off-box, so private memories are excluded (#112). */
  readonly isThirdParty = true;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, dimensions: number, model = 'voyage-3') {
    this.apiKey = apiKey;
    this.dimensions = dimensions;
    this.model = model;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const res = await fetch(VOYAGE_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ input: texts, model: this.model }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Voyage embeddings failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      data?: { embedding: number[]; index: number }[];
    };
    const data = json.data ?? [];
    // Order by `index` to be safe, then return the raw vectors.
    return data
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);
  }
}
