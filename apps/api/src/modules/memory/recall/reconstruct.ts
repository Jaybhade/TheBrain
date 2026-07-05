import type { ConversationTurn } from '@thebrain/types';
import {
  type LlmProvider,
  type ReconstructEvidence,
  type ReconstructResult,
  getLlmProvider,
} from '../llm/index.js';
import type { ReconstructMode } from './planner.js';

/**
 * Grounded reconstruction node (§05.5, ADR-0007) — node ④ of the read-path state
 * machine, after plan → fan-out → fuse → rerank. It synthesizes the answer from
 * ONLY the top-k reranked evidence, with a `[m-id]` citation on every factual
 * span (verbatim for numbers/names, paraphrase-with-attribution otherwise). The
 * `mode` (from the plan, #140) picks a pinpoint `single_answer` vs. a
 * `cluster_summary` roll-up.
 *
 * The one hard rule this node owns is §05.10: an EMPTY corpus is an explicit
 * empty-state — reconstruction is SKIPPED entirely (the LLM is never called) so
 * nothing can be invented. Stripping any uncited claims the model still emits and
 * calibrating confidence are the NEXT nodes (#144 citation verifier, #145
 * confidence bands); this node's job is to produce grounded, cited prose or an
 * honest empty-state.
 *
 * Recall is the §12 cardinal-sin-safe STRONG path (it runs per query, not per
 * capture); the injectable `provider` defaults to the process recall LLM
 * ({@link getLlmProvider}), which the model router (#75) resolves to the strong
 * class. Tests inject the deterministic fake for a hermetic, offline run.
 */

/** Re-export the shared numbered-evidence formatter as this node's public surface. */
export { formatReconstructEvidence as formatEvidence } from '../llm/index.js';

/** The node's result: the grounded answer, the ids it cited, and whether it grounded at all. */
export interface ReconstructNodeResult extends ReconstructResult {
  /** The reconstruct mode used (echoed for the caller / confidence node). */
  mode: ReconstructMode;
  /** True iff the answer cited ≥1 piece of evidence (an ungrounded answer is a miss). */
  grounded: boolean;
}

/** Options for {@link reconstruct}: an injectable provider (test seam) and #55 history. */
export interface ReconstructOptions {
  provider?: LlmProvider;
  history?: ConversationTurn[];
}

/**
 * Reconstruct a grounded, cited answer from the top-k `evidence` (§05.5). On an
 * EMPTY corpus it short-circuits to an explicit empty-state WITHOUT calling the
 * LLM (§05.10) — `grounded: false`, no citations, nothing invented. Otherwise it
 * delegates to the provider's grounded reconstruction and reports whether the
 * answer cited any evidence. `citedIds` are always a subset of `evidence` (the
 * provider intersects), so a hallucinated id can never surface as a citation.
 */
export async function reconstruct(
  query: string,
  evidence: ReconstructEvidence[],
  mode: ReconstructMode,
  options: ReconstructOptions = {},
): Promise<ReconstructNodeResult> {
  // §05.10 empty-state: no evidence ⇒ skip the model entirely, invent nothing.
  if (evidence.length === 0) {
    return {
      answer: `I don't have a memory about "${query}".`,
      citedIds: [],
      grounded: false,
      mode,
    };
  }

  const provider = options.provider ?? getLlmProvider();
  const { answer, citedIds } = await provider.reconstruct(query, evidence, mode, options.history);
  return { answer, citedIds, grounded: citedIds.length > 0, mode };
}
