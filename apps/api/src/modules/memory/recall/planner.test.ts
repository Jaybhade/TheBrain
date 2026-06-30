import { describe, expect, it } from 'vitest';
import { classify, planFor, type RetrievalPlan } from './planner.js';

/**
 * Hermetic, deterministic unit tests for the query planner (#140, ADR-0005 §05.2).
 * No network, no LLM, no DB — `classify`/`planFor` are pure functions over the
 * query string (+ optional session ctx), so each acceptance criterion is
 * verifiable in isolation. The fixture table below is the §05.2 classification
 * table turned into assertions.
 */

/** Look a doorway up by name within a plan (the order in `doorways` is fixed by role). */
function doorway(plan: RetrievalPlan, name: string) {
  return plan.doorways.find((d) => d.name === name);
}

describe('classify (§05.2 query-type heuristic)', () => {
  const cases: Array<{ query: string; expected: RetrievalPlan['queryType'] }> = [
    // LOOKUP — pinpoint fact, entity+attribute point lookups (AC1).
    { query: "What's Dr. Reyes' office number?", expected: 'LOOKUP' },
    { query: "what is sarah's email address", expected: 'LOOKUP' },
    { query: "what's the wifi password", expected: 'LOOKUP' },
    // TEMPORAL — the question is about TIME, not topic (AC1).
    { query: 'when did I last call mom?', expected: 'TEMPORAL' },
    { query: 'when did I first meet Priya?', expected: 'TEMPORAL' },
    { query: 'what did I do yesterday', expected: 'TEMPORAL' },
    { query: 'who did I talk to last week', expected: 'TEMPORAL' },
    // SUMMARIZE — many memories, one synthesis.
    { query: 'summarize my week', expected: 'SUMMARIZE' },
    { query: 'what do I know about the Acme deal', expected: 'SUMMARIZE' },
    { query: 'give me an overview of my project', expected: 'SUMMARIZE' },
    { query: 'tell me about my relationship with Sarah', expected: 'SUMMARIZE' },
    // OPEN — associative / "what connects to", and the default fallback.
    { query: "what's the link between the Acme deal and Sarah?", expected: 'OPEN' },
    { query: 'how is John connected to the merger', expected: 'OPEN' },
    { query: 'the dog ran across the field', expected: 'OPEN' },
  ];

  for (const { query, expected } of cases) {
    it(`classifies ${JSON.stringify(query)} as ${expected}`, () => {
      expect(classify(query)).toBe(expected);
    });
  }

  it('precedence: TEMPORAL beats LOOKUP when both cues present', () => {
    // "when did I last get Dr. Reyes' number" — a temporal cue ("when did I last")
    // is the dominant intent even though an entity+attribute is present.
    expect(classify("when did I last get Dr. Reyes' number?")).toBe('TEMPORAL');
  });

  it('session ctx is accepted and does not throw (#55 seam)', () => {
    expect(classify('what about it', { entities: ['person:priya'], topics: ['acme'] })).toBeTypeOf(
      'string',
    );
  });
});

describe('planFor (§05.2 retrieval plan)', () => {
  it('LOOKUP: keyword+vector shallow k=8, no graph, no temporal (AC1)', () => {
    const plan = planFor("What's Dr. Reyes' office number?");
    expect(plan.queryType).toBe('LOOKUP');

    // keyword + vector present and shallow.
    expect(doorway(plan, 'keyword')).toMatchObject({ k: 8 });
    expect(doorway(plan, 'vector')).toMatchObject({ k: 8 });
    // graph + temporal skipped entirely.
    expect(doorway(plan, 'graph')).toBeUndefined();
    expect(doorway(plan, 'temporal')).toBeUndefined();
    // High α/β, low γ/δ — relevance over warmth.
    expect(plan.weights.vector).toBeGreaterThan(plan.weights.graph);
    expect(plan.weights.bm25).toBeGreaterThan(plan.weights.heat);
    expect(plan.reconstruct).toBe('single_answer');
  });

  it('TEMPORAL: temporal primary, δ≈0, single_answer (AC1)', () => {
    const plan = planFor('when did I last call mom?');
    expect(plan.queryType).toBe('TEMPORAL');

    expect(doorway(plan, 'temporal')).toMatchObject({ role: 'primary' });
    // Vector/keyword present as filters (tiebreak on which event matches).
    expect(doorway(plan, 'vector')).toMatchObject({ role: 'filter' });
    expect(doorway(plan, 'keyword')).toMatchObject({ role: 'filter' });
    // graph walk skipped — intent is temporal, not relational.
    expect(doorway(plan, 'graph')).toBeUndefined();
    // δ (heat) de-weighted to ~0 — the oldest match may be the answer.
    expect(plan.weights.heat).toBeLessThanOrEqual(0.05);
    expect(plan.reconstruct).toBe('single_answer');
  });

  it('SUMMARIZE: wide k=40 + cluster reconstruct, graph merges aliases', () => {
    const plan = planFor('what do I know about the Acme deal');
    expect(plan.queryType).toBe('SUMMARIZE');

    expect(doorway(plan, 'vector')).toMatchObject({ k: 40 });
    expect(doorway(plan, 'temporal')).toMatchObject({ k: 40 });
    expect(doorway(plan, 'graph')).toBeDefined();
    expect(plan.reconstruct).toBe('cluster_summary');
  });

  it('OPEN: graph walk primary depth=2, vector seeds, high γ', () => {
    const plan = planFor("what's the link between the Acme deal and Sarah?");
    expect(plan.queryType).toBe('OPEN');

    const graph = doorway(plan, 'graph');
    expect(graph).toMatchObject({ role: 'primary', depth: 2 });
    expect(doorway(plan, 'vector')).toBeDefined();
    // High γ — proximity in the graph dominates the score.
    expect(plan.weights.graph).toBeGreaterThanOrEqual(plan.weights.vector);
    expect(plan.reconstruct).toBe('single_answer');
  });

  it('every plan carries a positive budget and well-formed weights', () => {
    for (const q of [
      "What's Dr. Reyes' office number?",
      'when did I last call mom?',
      'summarize my week',
      'what connects A and B',
    ]) {
      const plan = planFor(q);
      expect(plan.budgetMs).toBeGreaterThan(0);
      // weights are the {α,β,γ,δ} = {vector,bm25,graph,heat} shape.
      for (const w of [plan.weights.vector, plan.weights.bm25, plan.weights.graph, plan.weights.heat]) {
        expect(w).toBeGreaterThanOrEqual(0);
        expect(w).toBeLessThanOrEqual(1);
      }
      // at least one doorway is the primary.
      expect(plan.doorways.some((d) => d.role === 'primary')).toBe(true);
    }
  });
});
