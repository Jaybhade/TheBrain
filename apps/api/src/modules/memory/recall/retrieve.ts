import type { Memory } from '@thebrain/types';
import { type RankedHit, type RerankCandidate, applyRerank, reciprocalRankFusion } from '@thebrain/core';
import type { DateRange } from './date-range.js';
import { type DoorwayName, type SessionCtx, planFor } from './planner.js';
import { type DoorwayHit, type DoorwayRunners, runPlan } from './state-machine.js';

/**
 * Recall retrieval front-end (§05.2–05.4, ADR-0005/0007) — the composition that
 * finally WIRES the read-path state machine into the live `ask()`: classify the
 * query into a plan, fan the planned doorways out under budget ({@link runPlan}),
 * fuse the heterogeneous results by Reciprocal Rank Fusion, and rerank the
 * shortlist (cross-encoder × RRF × heat). Previously `ask()` opened a single
 * vector doorway; this opens every planned+wired doorway and fuses them, which is
 * where the graph/keyword-vs-pure-vector recall win comes from (#148).
 *
 * Doorways are INJECTED so this is unit-testable with fake runners (and so a
 * follow-up session cache, #206, can count retriever calls). Four doorways are
 * wired today — vector + keyword (dependency-free, run in parallel), graph (#248,
 * needs seed-entity derivation) and temporal (#249, needs NL date-range parsing).
 * The graph and temporal doorways are CONDITIONAL: they run only when the plan
 * requests them AND their precondition holds (≥1 seed entity / a parseable date
 * range); otherwise {@link runPlan} simply skips the unwired doorway and the query
 * degrades cleanly to today's vector+keyword behaviour.
 *
 * CALIBRATION NOTE: this changes retrieval ORDERING only. The §05.6 confidence
 * honesty-gate (miss band) stays calibrated on the vector doorway's cosine
 * scores — surfaced here as {@link RetrieveResult.topCosine}/`secondCosine` — so
 * the anti-fabrication behaviour is unchanged. Folding a real cross-doorway
 * AGREEMENT signal into confidence is a separate, eval-gated change (#148 set).
 */

/** Shortlist size fused/reranked before the answer node — matches RERANK_SHORTLIST_SIZE. */
export const RETRIEVE_SHORTLIST = 30;

/** A hydrated memory with its (doorway- or rerank-) score. */
export interface ScoredMemory {
  memory: Memory;
  score: number;
}

/** Injected doorway retrievers + reranker. Production wires the repository + rerank provider. */
export interface RetrievalDeps {
  /** Vector (cosine ANN) doorway. Called only when a query embedding exists. */
  vector(queryVec: number[], k: number): Promise<ScoredMemory[]>;
  /** Keyword (Postgres FTS) doorway. */
  keyword(query: string, k: number): Promise<ScoredMemory[]>;
  /**
   * Graph (γ associative walk) doorway (#248, §05.3). Wired only when the plan
   * requests `graph` AND the query names ≥1 known entity ({@link deriveSeedEntities}).
   */
  graph(seeds: string[], depth: number, k: number): Promise<ScoredMemory[]>;
  /** Derive graph seed-entity names from the query — deterministic, no LLM (§05.2). */
  deriveSeedEntities(query: string): Promise<string[]>;
  /**
   * Temporal (δ) doorway (#249, §05.3). Bounded B-tree scan over `[range.from,
   * range.to]`. Wired only when the plan requests `temporal` (TEMPORAL/SUMMARIZE
   * templates) AND {@link parseDateRange} yields a range. `searchByTimeRange`
   * returns time-ordered rows with NO score, so the wiring assigns a recency-RANK
   * score (earliest = highest) purely so RRF fusion has an ordering to consume.
   */
  temporal(range: DateRange, k: number): Promise<ScoredMemory[]>;
  /**
   * Parse the query's NL date cues into an absolute window — deterministic, no LLM
   * (§05.3). Returns `null` when the query names no recognised range (⇒ skip the
   * doorway). `now` is injected (invariant §2.6); production passes the request time.
   */
  parseDateRange(query: string, now: Date): DateRange | null;
  /**
   * Cross-encoder rerank of the shortlist → objectId→ce in [0,1]. `isPrivate` is
   * threaded so the wiring can apply the privacy fence (a private summary must
   * never reach a third-party reranker); fenced docs simply get no ce score.
   */
  rerank(query: string, docs: { objectId: string; text: string; isPrivate: boolean }[]): Promise<Map<string, number>>;
}

export interface RetrieveResult {
  /** Final reranked, hydrated hits (best first), capped at `limit`. */
  hits: ScoredMemory[];
  /** Doorways that returned within budget (telemetry). */
  doorwaysUsed: DoorwayName[];
  /** Best vector-cosine similarity among results — the confidence COVERAGE signal. */
  topCosine: number;
  /** Second-best vector cosine — with `topCosine`, the confidence MARGIN signal. */
  secondCosine: number;
  /**
   * The fused, hydrated shortlist (pre-`limit`) — the "working set" to cache for a
   * session (#206). A follow-up passes it back as `cached` to skip part of the fan-out.
   */
  workingSet: ScoredMemory[];
}

/**
 * Retrieve + fuse + rerank candidates for one query. Always resolves (the state
 * machine degrades on a slow/failing doorway); returns an empty hit list when no
 * doorway produced anything. Deterministic given its injected deps.
 */
export async function retrieveCandidates(
  deps: RetrievalDeps,
  {
    query,
    queryVec,
    limit,
    sessionCtx,
    cached,
    now = new Date(),
  }: {
    query: string;
    queryVec: number[] | null;
    limit: number;
    sessionCtx?: SessionCtx;
    /**
     * The request instant, threaded to {@link RetrievalDeps.parseDateRange} for the
     * temporal doorway (invariant §2.6 — the parser never reads the wall clock).
     * Defaults to `new Date()` at the boundary for the non-temporal call sites /
     * tests that don't exercise the doorway; production passes the request time.
     */
    now?: Date;
    /**
     * A prior session's working set (#206, §05.9). When present (a cache hit), it
     * is folded into fusion as an extra ranked list AND the keyword doorway is
     * skipped — fewer retriever calls on a follow-up. The vector doorway still runs
     * so the confidence signal is fresh for THIS query (never reuse stale cosine).
     */
    cached?: ScoredMemory[];
  },
): Promise<RetrieveResult> {
  const plan = planFor(query, sessionCtx);

  // Capture the hydrated memories (and raw vector cosines) as the budgeted runners
  // resolve; runPlan itself only threads objectId+score through for fusion.
  const memoryById = new Map<string, Memory>();
  const vectorCosine = new Map<string, number>();
  const capture = (rows: ScoredMemory[]): DoorwayHit[] => {
    for (const r of rows) memoryById.set(r.memory.id, r.memory);
    return rows.map((r) => ({ objectId: r.memory.id, score: r.score }));
  };

  const runners: DoorwayRunners = {};
  if (queryVec) {
    runners.vector = async () => {
      const rows = await deps.vector(queryVec, RETRIEVE_SHORTLIST);
      for (const r of rows) vectorCosine.set(r.memory.id, r.score);
      return capture(rows);
    };
  }
  // On a cache hit the working set stands in for the keyword + graph doorways —
  // skip them (the "fewer retriever calls" win). On a miss, fan out fully.
  if (!cached) {
    runners.keyword = async () => capture(await deps.keyword(query, RETRIEVE_SHORTLIST));

    // Graph (γ) doorway (#248): wired only when the plan requests it AND the query
    // names ≥1 known entity. No seeds ⇒ no runner ⇒ runPlan degrades (skips it),
    // exactly as before. Seed derivation is deterministic + on-box (no LLM/embed).
    const graphDoorway = plan.doorways.find((d) => d.name === 'graph');
    if (graphDoorway) {
      const seeds = await deps.deriveSeedEntities(query);
      if (seeds.length > 0) {
        const depth = graphDoorway.depth ?? 2;
        runners.graph = async () => capture(await deps.graph(seeds, depth, graphDoorway.k ?? RETRIEVE_SHORTLIST));
      }
    }

    // Temporal (δ) doorway (#249): wired only when the plan requests it (TEMPORAL /
    // SUMMARIZE templates) AND the query carries a parseable NL date range. No
    // range ⇒ no runner ⇒ runPlan degrades to vector+keyword, exactly as before.
    // Parsing is deterministic + on-box (no LLM/embed). `searchByTimeRange` returns
    // time-ordered rows with NO score, so we assign a recency-RANK score (earliest
    // position = highest) purely to give RRF a stable ordering to fuse on — heat is
    // deliberately δ≈0 for temporal asks (planner PLAN_TEMPLATES), so ranking here
    // is by window position, not warmth.
    const temporalDoorway = plan.doorways.find((d) => d.name === 'temporal');
    if (temporalDoorway) {
      const range = deps.parseDateRange(query, now);
      if (range) {
        const k = temporalDoorway.k ?? RETRIEVE_SHORTLIST;
        runners.temporal = async () => capture(await deps.temporal(range, k));
      }
    }
  }

  const { results } = await runPlan(plan, runners);

  const lists: RankedHit[][] = [];
  const doorwaysUsed: DoorwayName[] = [];
  for (const name of Object.keys(results) as DoorwayName[]) {
    doorwaysUsed.push(name);
    lists.push(results[name]!);
  }
  // Fold the cached working set in as one more ranked list (its memories seed the
  // hydration map too, so fused ids that came only from the cache still resolve).
  if (cached && cached.length > 0) {
    for (const r of cached) memoryById.set(r.memory.id, r.memory);
    lists.push(cached.map((r) => ({ objectId: r.memory.id, score: r.score })));
  }

  const fused = reciprocalRankFusion(lists);
  const shortlist = fused.slice(0, RETRIEVE_SHORTLIST);

  const ceById =
    shortlist.length > 0
      ? await deps.rerank(
          query,
          shortlist.map((f) => {
            const m = memoryById.get(f.objectId)!;
            return { objectId: f.objectId, text: m.summary ?? m.text, isPrivate: m.isPrivate };
          }),
        )
      : new Map<string, number>();

  const candidates: RerankCandidate[] = shortlist.map((f) => ({
    objectId: f.objectId,
    rrf: f.rrf,
    ce: ceById.get(f.objectId) ?? 0,
    heat: memoryById.get(f.objectId)!.heat,
  }));
  const reranked = applyRerank(candidates);

  const hits: ScoredMemory[] = reranked
    .slice(0, limit)
    .map((r) => ({ memory: memoryById.get(r.objectId)!, score: r.final }));

  // Confidence signals stay on vector cosine (see CALIBRATION NOTE above).
  const cosines = [...vectorCosine.values()].sort((a, b) => b - a);

  // The working set to cache: the fused shortlist, hydrated, in fused order.
  const workingSet: ScoredMemory[] = shortlist.map((f) => ({
    memory: memoryById.get(f.objectId)!,
    score: f.rrf,
  }));

  return { hits, doorwaysUsed, topCosine: cosines[0] ?? 0, secondCosine: cosines[1] ?? 0, workingSet };
}
