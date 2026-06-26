/**
 * Recall LLM provider seam (#5). The single Recall agent embeds the query, does
 * ANN retrieval over pgvector, then hands the top contexts to an LLM to compose
 * a GROUNDED answer. Providers are tiny and dependency-free (global `fetch`);
 * the factory picks the real Claude provider when an API key is present, else a
 * deterministic local fake so dev/CI/tests run offline and reproducibly.
 *
 * § 13.5: citations are the one thing never fakeable — the provider only ever
 * reports which of the PROVIDED context ids it used; the caller maps those back
 * to real retrieved memories. A provider can never invent a memory id.
 */
export interface LlmProvider {
  /**
   * Answer `query` using ONLY the supplied `contexts` (retrieved memories).
   * Returns the prose answer plus the ids of the contexts it actually used.
   */
  answer(
    query: string,
    contexts: { id: string; text: string }[],
  ): Promise<{ answer: string; usedIds: string[] }>;
}
