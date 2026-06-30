import type { EmbeddingProvider } from './provider.js';

const OPENAI_URL = 'https://api.openai.com/v1/embeddings';

/**
 * OpenAI embeddings (alternative real provider). Uses `text-embedding-3-small`
 * by default via global `fetch` — no SDK dependency. Key from `env.OPENAI_API_KEY`.
 * The `dimensions` param asks OpenAI to return vectors of that width (the v3
 * models support truncation), keeping output aligned with the pgvector column.
 */
export class OpenAIProvider implements EmbeddingProvider {
  readonly dimensions: number;
  /** Sends text to OpenAI's API — off-box, so private memories are excluded (#112). */
  readonly isThirdParty = true;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, dimensions: number, model = 'text-embedding-3-small') {
    this.apiKey = apiKey;
    this.dimensions = dimensions;
    this.model = model;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const res = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ input: texts, model: this.model, dimensions: this.dimensions }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OpenAI embeddings failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      data?: { embedding: number[]; index: number }[];
    };
    const data = json.data ?? [];
    return data
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);
  }
}
