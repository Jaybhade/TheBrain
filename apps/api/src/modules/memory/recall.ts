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

/**
 * Temporal doorway (#137, ADR-0004 §05.2/§05.3) — recency POSITION in [0, 1].
 *
 * The temporal doorway's primary role is GATING the window, not ranking (δ≈0):
 * `searchByTimeRange` returns `{ memory, ts }` with NO score. This pure helper
 * is the small, optional convenience for callers that nonetheless want a recency
 * signal — e.g. a tie-break — by mapping a row's `ts` to its position within the
 * `[oldest, newest]` window of a result set: 0 = the oldest row, 1 = the newest.
 *
 * It is deliberately NOT fusion (RRF / rerank / heat-nudge — that is #80). It is
 * a normalized position, nothing more: linear in time across the window. A
 * degenerate window (one row, or all rows sharing a timestamp) has no spread to
 * normalize over, so every row scores 1 (treat "the only point" as fully recent
 * rather than dividing by zero). Inputs are ISO-8601 strings (the `ts`/createdAt
 * shape the contract carries); an unparseable `ts` scores 0.
 */
export function recencyPosition(ts: string, window: { oldest: string; newest: string }): number {
  const t = Date.parse(ts);
  const oldest = Date.parse(window.oldest);
  const newest = Date.parse(window.newest);
  if (Number.isNaN(t) || Number.isNaN(oldest) || Number.isNaN(newest)) return 0;
  const span = newest - oldest;
  if (span <= 0) return 1; // degenerate window — no spread to normalize over.
  return Math.max(0, Math.min(1, (t - oldest) / span));
}
