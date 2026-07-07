import { describe, expect, it } from 'vitest';
import { buildSeedMemories } from '../../../../../scripts/seed-data.js';
import { EVAL_QUESTIONS, formatReport, runEval } from './graph-vs-vector.js';

/**
 * Phase-1 exit-criterion eval (#148, §13): the full read-path machine must
 * measurably out-recall a pure-vector baseline over the #59 seed corpus —
 * especially on ASSOCIATIVE questions, where the answer shares an entity with the
 * query but few of its words, so only the graph doorway reaches it. Hermetic:
 * deterministic fixtures + fake providers, no DB/network (see graph-vs-vector.ts
 * for the methodology + honesty caveats). The held-out question set lives in the
 * harness as {@link EVAL_QUESTIONS}, shared with the #257 CI regression gate.
 */

describe('#148 — graph-walk recall beats pure-vector (Phase-1 exit criterion)', () => {
  const corpus = buildSeedMemories('eval-user');

  it('curates a held-out set of 15–25 Q/A pairs including associative questions', () => {
    expect(EVAL_QUESTIONS.length).toBeGreaterThanOrEqual(15);
    expect(EVAL_QUESTIONS.length).toBeLessThanOrEqual(25);
    expect(EVAL_QUESTIONS.filter((q) => q.kind === 'associative').length).toBeGreaterThanOrEqual(5);
  });

  // AC1: the full read-path SM measurably outscores the vector-only baseline.
  it('the full machine measurably out-recalls the pure-vector baseline', async () => {
    const report = await runEval(corpus, EVAL_QUESTIONS, 5);
    console.log(`\n${formatReport(report)}\n`);

    // AC1: the full machine measurably out-recalls the pure-vector doorway.
    expect(report.full.recallAtK).toBeGreaterThan(report.baseline.recallAtK);
    expect(report.full.recallAtK - report.baseline.recallAtK).toBeGreaterThanOrEqual(0.15);

    // Stronger: it also beats even the GENEROUS lexical baseline overall...
    expect(report.full.recallAtK).toBeGreaterThan(report.lexicalBaseline.recallAtK);
    // ...and the advantage is DECISIVE on the associative subset, where a
    // surface-similarity pass confidently ranks lexical decoys and buries the
    // graph-linked answer — only the graph walk recovers it.
    expect(report.full.associativeRecallAtK).toBeGreaterThan(report.lexicalBaseline.associativeRecallAtK);
    expect(report.full.associativeRecallAtK).toBeGreaterThan(report.baseline.associativeRecallAtK);
  });

  // AC2: repeatable offline — identical inputs, identical scores, every run.
  it('is deterministic and offline (repeatable)', async () => {
    const a = await runEval(corpus, EVAL_QUESTIONS, 5);
    const b = await runEval(corpus, EVAL_QUESTIONS, 5);
    expect(b).toEqual(a);
  });
});
