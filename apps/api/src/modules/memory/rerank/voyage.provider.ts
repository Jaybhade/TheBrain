import type { RerankDoc, RerankProvider, RerankScore } from './provider.js';

const VOYAGE_RERANK_URL = 'https://api.voyageai.com/v1/rerank';

/**
 * Voyage AI cross-encoder reranker (default hosted provider). Uses `rerank-2`
 * via global `fetch` — no SDK dependency. Key from `env.VOYAGE_API_KEY` (shared
 * with the Voyage embedder). Selected by the factory only when a key is present;
 * absent → the deterministic {@link FakeRerankProvider} fallback.
 *
 * Voyage returns `{ data: [{ index, relevance_score }] }` scored in [0, 1] and
 * may reorder/prune, so we map each result back to its input `objectId` by
 * `index`. Any candidate Voyage omits scores 0 (it was not judged relevant),
 * never invents an id, and never throws on a partial response.
 */
export class VoyageRerankProvider implements RerankProvider {
  /** Sends summaries to Voyage's API — off-box, so private memories are excluded (#112). */
  readonly isThirdParty = true;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model = 'rerank-2') {
    this.apiKey = apiKey;
    this.model = model;
  }

  async rerank(query: string, docs: RerankDoc[]): Promise<RerankScore[]> {
    if (docs.length === 0) return [];

    const res = await fetch(VOYAGE_RERANK_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        query,
        documents: docs.map((d) => d.text),
        model: this.model,
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Voyage rerank failed: ${res.status} ${res.statusText} ${body}`);
    }

    const json = (await res.json()) as {
      data?: { index: number; relevance_score: number }[];
    };

    // Default every candidate to 0, then overlay the scores Voyage returned,
    // mapping by input index. A candidate Voyage omits stays 0.
    const scores: RerankScore[] = docs.map((d) => ({ objectId: d.objectId, score: 0 }));
    for (const row of json.data ?? []) {
      const target = scores[row.index];
      if (target) target.score = row.relevance_score;
    }
    return scores;
  }
}
