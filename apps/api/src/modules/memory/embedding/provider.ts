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
  /** Embed a batch of DOCUMENTS (memory text) → one vector per input, in order. */
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Embed a batch of QUERIES. Optional: providers that embed queries and
   * documents into the same space symmetrically (OpenAI, Voyage, the fake) omit
   * it and the caller falls back to {@link embed}.
   *
   * Some retrieval models are trained ASYMMETRICALLY — the query is prefixed
   * with an instruction while the document is embedded bare. Embedding a query
   * as though it were a document then puts it in a systematically different
   * place, depressing cosine against every stored memory. `mxbai-embed-large` is
   * one such model, and getting this wrong measurably cost real recalls: on the
   * live corpus "What is my name?" scored 0.5337 against "My name is Jayesh"
   * (below the §05.6 miss floor → an honest miss) and 0.5663 with the prompt.
   */
  embedQuery?(texts: string[]): Promise<number[][]>;
}

/**
 * Embed queries through a provider's asymmetric query path when it has one,
 * else through {@link EmbeddingProvider.embed}. One helper so every read path
 * gets the right treatment without each call site knowing which providers are
 * asymmetric.
 */
export function embedQueries(
  provider: EmbeddingProvider,
  texts: string[],
): Promise<number[][]> {
  return provider.embedQuery ? provider.embedQuery(texts) : provider.embed(texts);
}
