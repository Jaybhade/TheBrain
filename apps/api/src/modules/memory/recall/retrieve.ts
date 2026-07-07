import type { Memory } from '@thebrain/types';
import { type RankedHit, type RerankCandidate, applyRerank, reciprocalRankFusion } from '@thebrain/core';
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
 * follow-up session cache, #206, can count retriever calls). Two doorways are
 * wired today — vector + keyword, both dependency-free to run in parallel. The
 * graph (needs seed-entity derivation) and temporal (needs NL date-range parsing)
 * doorways are planned-but-unwired: {@link runPlan} simply skips a planned doorway
 * with no runner, so they degrade cleanly until their own follow-ups land.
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
}

/**
 * Retrieve + fuse + rerank candidates for one query. Always resolves (the state
 * machine degrades on a slow/failing doorway); returns an empty hit list when no
 * doorway produced anything. Deterministic given its injected deps.
 */
export async function retrieveCandidates(
  deps: RetrievalDeps,
  { query, queryVec, limit, sessionCtx }: { query: string; queryVec: number[] | null; limit: number; sessionCtx?: SessionCtx },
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

  const runners: DoorwayRunners = {
    keyword: async () => capture(await deps.keyword(query, RETRIEVE_SHORTLIST)),
  };
  if (queryVec) {
    runners.vector = async () => {
      const rows = await deps.vector(queryVec, RETRIEVE_SHORTLIST);
      for (const r of rows) vectorCosine.set(r.memory.id, r.score);
      return capture(rows);
    };
  }

  const { results } = await runPlan(plan, runners);

  const lists: RankedHit[][] = [];
  const doorwaysUsed: DoorwayName[] = [];
  for (const name of Object.keys(results) as DoorwayName[]) {
    doorwaysUsed.push(name);
    lists.push(results[name]!);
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

  return { hits, doorwaysUsed, topCosine: cosines[0] ?? 0, secondCosine: cosines[1] ?? 0 };
}
