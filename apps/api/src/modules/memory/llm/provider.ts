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
import type { ConversationTurn } from '@thebrain/types';

export interface LlmProvider {
  /**
   * Answer `query` using ONLY the supplied `contexts` (retrieved memories).
   * Returns the prose answer plus the ids of the contexts it actually used.
   *
   * `history` (#55), when non-empty, is prior conversation turns prepended as
   * CONTEXT ONLY so follow-up questions resolve — it never grounds the answer
   * and never produces a citation. Grounding + citations remain strictly the
   * provided `contexts` (§ 13.5).
   */
  answer(
    query: string,
    contexts: { id: string; text: string }[],
    history?: ConversationTurn[],
  ): Promise<{ answer: string; usedIds: string[] }>;

  /**
   * Encoder summarize stage (#97): distil `text` into a concise structured
   * `summary` on the cheap model class. The summary is what the encoder
   * re-embeds (it is the FTS source, #79, and the recall reconstruction source,
   * #80), so it must be a faithful, shorter rendering of the input — never an
   * invention. Returns the summary string; the caller persists it, re-embeds
   * off it, bumps `version` and appends to `provenance.history`.
   */
  summarize(text: string): Promise<string>;
}
