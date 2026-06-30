/**
 * Recall citation selection (#67) — kept pure and side-effect-free so the
 * citation invariant (§ 13.5) can be unit-tested offline, away from the DB and
 * the LLM. `ask()` in `memory.service.ts` wires this into the response.
 */

/**
 * The minimal shape `selectCitations` needs from a retrieval hit: a memory with
 * an id plus its similarity score. The real hits carry far more, but narrowing
 * to this keeps the helper reusable and trivially testable.
 */
export type ScoredHit = { memory: { id: string }; score: number };

/**
 * Cite ONLY the public hits the LLM actually grounded its answer in.
 *
 * `usedIds` is the LLM's report of which memory ids it used. We return the
 * subset of `publicHits` whose id appears there, preserving `publicHits` order
 * (retrieval order, strongest first) — never `usedIds` order.
 *
 * Crucially, when `usedIds` is EMPTY we return `[]`. An empty `usedIds` means
 * the model grounded its answer in nothing — a "don't know" — so it must ship
 * no citation. (The old code fell back to citing every public hit here, which
 * attached a stray citation to "I don't know"; see #67/#48.) Ids not present in
 * `publicHits` are ignored, so a hallucinated id can never conjure a citation.
 */
export function selectCitations<T extends ScoredHit>(publicHits: T[], usedIds: string[]): T[] {
  if (usedIds.length === 0) return [];
  const usedSet = new Set(usedIds);
  return publicHits.filter((h) => usedSet.has(h.memory.id));
}

/**
 * Whether the LLM grounded its answer in at least one retrieved memory. An
 * empty `usedIds` is a "don't know" — the caller must drop citations and floor
 * confidence rather than ship an ungrounded answer with a stray citation (#67).
 */
export function isGroundedAnswer(usedIds: string[]): boolean {
  return usedIds.length > 0;
}
