import type { RerankDoc, RerankProvider, RerankScore } from './provider.js';

/** Lowercased tokens too common to carry relevance signal — dropped before overlap. */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'with', 'at', 'in', 'on', 'of', 'to',
  'for', 'from', 'by', 'near', 'about', 'what', 'did', 'do', 'does', 'is', 'was',
  'were', 'are', 'be', 'my', 'me', 'i', 'we', 'they', 'he', 'she', 'it', 'this',
  'that', 'say', 'said', 'says', 'tell', 'told',
]);

/** Content tokens: lowercase, alphanumeric runs ≥3 chars, stopwords removed, deduped. */
function contentTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    out.add(raw);
  }
  return out;
}

/**
 * A deterministic, network-free reranker. Approximates a cross-encoder by the
 * Jaccard overlap of the query's content tokens with the document's:
 *
 *   score = |Q ∩ D| / |Q ∪ D|   ∈ [0, 1]
 *
 * The SAME (query, doc) pair always yields the SAME score, so tests/CI are
 * reproducible and dev works offline. It is NOT a real cross-encoder — it reads
 * tokens, not meaning, so a genuine synonym false friend (e.g. "dose" vs the
 * query's "dosage") scores near zero exactly because the surface forms differ.
 * Real joint-relevance quality is the hosted provider's job; this fake exists so
 * the seam is always wired and the RRF + δ·heat baseline degrades gracefully.
 * Used whenever no reranker key is set (or RERANK_PROVIDER=fake).
 */
export class FakeRerankProvider implements RerankProvider {
  /** In-process, network-free — safe for private memories (#112). */
  readonly isThirdParty = false;

  async rerank(query: string, docs: RerankDoc[]): Promise<RerankScore[]> {
    const q = contentTokens(query);
    return docs.map((doc) => {
      const d = contentTokens(doc.text);
      let intersection = 0;
      for (const t of q) if (d.has(t)) intersection += 1;
      const union = q.size + d.size - intersection;
      const score = union === 0 ? 0 : intersection / union;
      return { objectId: doc.objectId, score };
    });
  }
}
