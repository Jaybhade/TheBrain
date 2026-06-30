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
  /**
   * Whether this provider sends text off-box to a third-party API. The privacy
   * fence (#112, ADR-0003) uses this to exclude private memories from
   * third-party embedding: a private memory's text must never leave the box, so
   * it is not embedded by a third-party provider (it stays recallable via the
   * in-Postgres keyword/FTS doorway). The local fake is `false` — it embeds
   * in-process, so private rows may be embedded by it.
   */
  readonly isThirdParty: boolean;
  /** Embed a batch of texts → one vector per input, in order. */
  embed(texts: string[]): Promise<number[][]>;
}
