/**
 * Cross-encoder reranker seam (#142, §05.4, ADR-0007). The recall read path fuses
 * the doorway lists with RRF (#141), then reranks the top-~30 shortlist by reading
 * each `(query, summary)` pair JOINTLY — the move that separates "matched a word"
 * from "answers the question" and buries lexical false friends a keyword search
 * surfaces. Providers are tiny and dependency-free (global `fetch`); the factory
 * picks a hosted reranker when a key is present, else a deterministic local fake
 * so dev/CI/tests run offline and reproducibly (the RRF + δ·heat baseline still
 * orders sanely with the fake). Mirrors the embedding (#4) and LLM (#5) seams.
 */

/** One shortlist candidate to rerank: an id and the text the cross-encoder reads. */
export interface RerankDoc {
  /** The memory object id — echoed back on the result so the caller maps scores. */
  objectId: string;
  /** The text read jointly with the query — the object's summary (§05.5, #79). */
  text: string;
}

/** A cross-encoder relevance score for one candidate, in [0, 1]. */
export interface RerankScore {
  objectId: string;
  /** Joint (query, text) relevance in [0, 1] — higher is more relevant. */
  score: number;
}

export interface RerankProvider {
  /**
   * Whether this provider sends text off-box to a third-party API. The privacy
   * fence (#112, ADR-0003) uses this the same way the embedding/LLM seams do: a
   * private memory's summary must never leave the box, so a third-party reranker
   * must not be handed private candidates (they fall back to the RRF + δ·heat
   * ordering). The local fake is `false` — it scores in-process.
   */
  readonly isThirdParty: boolean;

  /**
   * Score each `docs` candidate for joint relevance to `query`, returning one
   * {@link RerankScore} per input (order not significant — the caller maps by
   * `objectId`). Runs only on the ~30-doc shortlist, never the corpus. Must never
   * invent an id: every returned `objectId` is one that was passed in.
   */
  rerank(query: string, docs: RerankDoc[]): Promise<RerankScore[]>;
}
