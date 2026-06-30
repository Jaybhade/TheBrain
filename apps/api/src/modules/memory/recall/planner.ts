import type { RetrievalWeights } from '@thebrain/types';

/**
 * Recall query planner (#140, ADR-0005 §05.2) — node ① of the read-path state
 * machine. A FAST, deterministic, offline classifier that turns a query (+ an
 * optional session context #55 fills) into a RETRIEVAL PLAN: which doorways to
 * open, each one's role and `k`, the fusion weights `{α,β,γ,δ}`, a `budget_ms`,
 * and the `reconstruct` mode. It replaces the unconditional single-ANN call in
 * `ask()` (§05.2) — "don't search everything, search the right thing".
 *
 * This module owns ONLY the plan. The doorway bodies (graph walk, clustering,
 * fusion internals) are #141 and later; the plan NAMES them. There is no LLM and
 * no network here by design (ADR-0005: every node is unit-testable offline).
 */

/** The four query classes from the §05.2 classification table. */
export type QueryType = 'LOOKUP' | 'TEMPORAL' | 'SUMMARIZE' | 'OPEN';

/** The named doorways the plan can open (ADR-0004 retrievers; `graph` not built yet). */
export type DoorwayName = 'vector' | 'keyword' | 'temporal' | 'graph';

/** A doorway's part in the plan: it leads (`primary`), narrows (`filter`), or backs (`support`). */
export type DoorwayRole = 'primary' | 'filter' | 'support';

/** How the reconstruct node (§05.5) answers: one fact vs. a roll-up over many. */
export type ReconstructMode = 'single_answer' | 'cluster_summary';

/** A single planned doorway: which retriever, its role, depth `k`, and (graph) walk depth. */
export interface PlannedDoorway {
  name: DoorwayName;
  role: DoorwayRole;
  /** Per-doorway result depth (the §05.2 `k`). */
  k: number;
  /** Graph-walk depth (OPEN only; §05.2 depth=2). Undefined for non-graph doorways. */
  depth?: number;
  /** Sort order for the temporal B-tree scan ('desc' = most recent first). */
  order?: 'asc' | 'desc';
}

/**
 * The retrieval plan — the §05.2 "planner output". `weights` reuses
 * {@link RetrievalWeights} (`{vector,bm25,graph,heat}` = `{α,β,γ,δ}`) so the
 * plan speaks the same language as the existing hybrid-score code (`@thebrain/core`).
 */
export interface RetrievalPlan {
  queryType: QueryType;
  doorways: PlannedDoorway[];
  weights: RetrievalWeights;
  /** Total wall-clock budget for the fan-out; a doorway exceeding its slice is dropped. */
  budgetMs: number;
  reconstruct: ReconstructMode;
}

/**
 * Optional session context (#55 owns filling this — ADR-0005 open question 3).
 * The planner ACCEPTS it and may let it nudge classification, but does NOT own
 * or store conversation state. Today it is a thin seam.
 */
export interface SessionCtx {
  entities?: string[];
  topics?: string[];
}

// --- Classification cues (small, ordered, commented — §05.2) ---------------

/**
 * TEMPORAL cues: the question is about TIME, not topic ("when did I", "last/first
 * time", relative-time words). Checked FIRST — a temporal frame dominates intent
 * even when an entity+attribute is also present ("when did I last get X's number").
 */
const TEMPORAL_CUES = [
  /\bwhen (did|was|were|have|had|do|does)\b/,
  /\b(last|first) (time|call|met|saw|talked|spoke|visited)\b/,
  /\b(yesterday|today|tonight|tomorrow)\b/,
  /\blast (night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/,
  /\b(this|next) (week|month|year)\b/,
  /\b\d+ (days?|weeks?|months?|years?) ago\b/,
  /\b(recently|earlier|ago)\b/,
];

/**
 * SUMMARIZE cues: many memories → one synthesis ("summarize", "overview", "what
 * do I know about", "tell me about"). Checked before LOOKUP because "what do I
 * know about X" superficially looks like a `what ... X` lookup but wants a roll-up.
 */
const SUMMARIZE_CUES = [
  /\b(summari[sz]e|summary|overview|recap|roundup|round-up)\b/,
  /\bwhat (do|did) i know about\b/,
  /\btell me (about|everything)\b/,
  /\bwhat('?s| is| has| have) (been )?(happening|going on)\b/,
  /\b(my )?(relationship|history) with\b/,
];

/**
 * LOOKUP cues: a pinpoint fact — an entity+attribute point lookup with one exact
 * answer ("what's X's number/email/address/password"). Narrow on purpose so it
 * does not swallow open-ended "what" questions, which fall through to OPEN.
 */
const LOOKUP_ATTRIBUTES =
  /\b(number|phone|email|e-mail|address|password|pin|code|birthday|age|name|title|extension|zip|postcode)\b/;
const LOOKUP_FRAME = /^\s*(what'?s|what is|what was|who'?s|who is|where'?s|where is)\b/;

/**
 * OPEN cues: associative / "what connects to" — relationships matter. Also the
 * DEFAULT fallback for anything unclassified (graph walk primary, depth 2).
 */
const OPEN_CUES = [
  /\b(connect|connection|connected|link|linked|related|relationship between|between .+ and )\b/,
  /\bhow (is|are|did|does) .+ (connect|relate|link|tie)\b/,
];

/**
 * Classify a query into one of the four §05.2 types. FAST, deterministic, no
 * LLM/network. Precedence (documented, ordered): TEMPORAL → SUMMARIZE → OPEN →
 * LOOKUP → OPEN(default). Temporal wins first because a time frame is the
 * dominant intent; summarize before lookup so "what do I know about X" rolls up
 * rather than point-looks-up; explicit OPEN cues beat a bare lookup; a narrow
 * entity+attribute frame is LOOKUP; everything else is OPEN (open-ended).
 *
 * `sessionCtx` is accepted (the #55 seam) and may nudge classification, but the
 * planner does not own conversation state.
 */
export function classify(query: string, _sessionCtx?: SessionCtx): QueryType {
  const q = query.toLowerCase();

  // 1. TEMPORAL — a time frame dominates intent.
  if (TEMPORAL_CUES.some((re) => re.test(q))) return 'TEMPORAL';

  // 2. SUMMARIZE — roll-up cues, before LOOKUP swallows "what do I know about X".
  if (SUMMARIZE_CUES.some((re) => re.test(q))) return 'SUMMARIZE';

  // 3. OPEN (explicit) — associative "what connects to" beats a bare lookup.
  if (OPEN_CUES.some((re) => re.test(q))) return 'OPEN';

  // 4. LOOKUP — narrow entity+attribute point lookup with a "what's X" frame.
  if (LOOKUP_FRAME.test(q) && LOOKUP_ATTRIBUTES.test(q)) return 'LOOKUP';

  // 5. OPEN — the open-ended default fallback.
  return 'OPEN';
}

// --- Plan templates (the §05.2 classification table, encoded) --------------

/**
 * One plan per query type, matching the §05.2 table exactly:
 *
 *  LOOKUP    keyword+vector shallow k=8, skip graph+temporal, high α/β low γ/δ,
 *            budget ~250ms, single_answer.
 *  TEMPORAL  temporal B-tree primary (desc, k=12) + vector/keyword filters (k=8),
 *            graph skipped, δ≈0 (heat de-weighted), budget 600ms, single_answer.
 *  SUMMARIZE temporal+vector wide (k=40) + graph (alias merge), budget ~1200ms,
 *            cluster_summary.
 *  OPEN      graph walk primary depth=2 + vector seed, high γ, budget ~800ms,
 *            single_answer.
 *
 * Weights are `{vector:α, bm25:β, graph:γ, heat:δ}` (the §05.3 / `@thebrain/core`
 * shape). The LOOKUP/TEMPORAL weight rows reproduce the §05.2 worked example.
 */
const PLAN_TEMPLATES: Record<QueryType, Omit<RetrievalPlan, 'queryType'>> = {
  LOOKUP: {
    // Lean on keyword (FTS+trgm) + vector, shallow. Skip graph + temporal.
    doorways: [
      { name: 'keyword', role: 'primary', k: 8 },
      { name: 'vector', role: 'primary', k: 8 },
    ],
    // High α/β, low γ/δ — relevance over warmth.
    weights: { vector: 0.45, bm25: 0.45, graph: 0.05, heat: 0.05 },
    budgetMs: 250,
    reconstruct: 'single_answer',
  },
  TEMPORAL: {
    // B-tree first (bound the time range), vector/keyword as tiebreak filters.
    // Graph skipped — intent is temporal, not relational.
    doorways: [
      { name: 'temporal', role: 'primary', k: 12, order: 'desc' },
      { name: 'vector', role: 'filter', k: 8 },
      { name: 'keyword', role: 'filter', k: 8 },
    ],
    // δ≈0: heat de-weighted — the oldest match may be the answer (§05.2/§05.3).
    weights: { vector: 0.3, bm25: 0.25, graph: 0.05, heat: 0.0 },
    budgetMs: 600,
    reconstruct: 'single_answer',
  },
  SUMMARIZE: {
    // Temporal window + vector wide, k=40 then cluster. Graph merges entity
    // aliases before summarizing.
    doorways: [
      { name: 'vector', role: 'primary', k: 40 },
      { name: 'temporal', role: 'support', k: 40, order: 'desc' },
      { name: 'graph', role: 'support', k: 20, depth: 1 },
    ],
    weights: { vector: 0.4, bm25: 0.2, graph: 0.25, heat: 0.15 },
    budgetMs: 1200,
    reconstruct: 'cluster_summary',
  },
  OPEN: {
    // Graph walk primary, depth=2 from seed entities; vector seeds the walk from
    // the query's semantic centroid. High γ — graph proximity dominates.
    doorways: [
      { name: 'graph', role: 'primary', k: 20, depth: 2 },
      { name: 'vector', role: 'filter', k: 12 },
    ],
    weights: { vector: 0.25, bm25: 0.1, graph: 0.5, heat: 0.15 },
    budgetMs: 800,
    reconstruct: 'single_answer',
  },
};

/**
 * Build the §05.2 retrieval plan for a query. Pure: `classify` picks the type,
 * then the matching template is returned as a fresh, independently-mutable plan
 * object (deep-copied so callers — e.g. the budget runner overriding `budgetMs`
 * — never mutate the shared template).
 */
export function planFor(query: string, sessionCtx?: SessionCtx): RetrievalPlan {
  const queryType = classify(query, sessionCtx);
  const template = PLAN_TEMPLATES[queryType];
  return {
    queryType,
    doorways: template.doorways.map((d) => ({ ...d })),
    weights: { ...template.weights },
    budgetMs: template.budgetMs,
    reconstruct: template.reconstruct,
  };
}
