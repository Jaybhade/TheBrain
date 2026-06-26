/**
 * Embedding provider seam (#4). The encoder embeds a memory's text and stores
 * the vector in pgvector so recall (#5) can do ANN search. Providers are tiny
 * and dependency-free (global `fetch`); the factory picks a real provider when
 * an API key is present, else a deterministic local fake so dev/CI/tests run
 * offline and reproducibly.
 */
export interface EmbeddingProvider {
  /** Output vector width. Must match the `embedding vector(N)` column. */
  readonly dimensions: number;
  /** Embed a batch of texts → one vector per input, in order. */
  embed(texts: string[]): Promise<number[][]>;
}
