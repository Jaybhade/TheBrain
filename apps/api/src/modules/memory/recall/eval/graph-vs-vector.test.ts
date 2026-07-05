import { describe, expect, it } from 'vitest';
import { buildSeedMemories } from '../../../../../scripts/seed-data.js';
import { type EvalQuestion, formatReport, runEval } from './graph-vs-vector.js';

/**
 * Phase-1 exit-criterion eval (#148, §13): the full read-path machine must
 * measurably out-recall a pure-vector baseline over the #59 seed corpus —
 * especially on ASSOCIATIVE questions, where the answer shares an entity with the
 * query but few of its words, so only the graph doorway reaches it. Hermetic:
 * deterministic fixtures + fake providers, no DB/network (see graph-vs-vector.ts
 * for the methodology + honesty caveats).
 */

/**
 * ~18 hand-curated held-out Q/A pairs over the seed corpus. `direct` questions
 * share surface wording with the answer (a vector pass should find them);
 * `associative` questions name an entity but describe the answer obliquely, so a
 * similarity search ranks other memories higher and the answer is reached only by
 * the graph doorway one hop from the query's entities.
 */
const QUESTIONS: EvalQuestion[] = [
  // ── direct: surface overlap should find these (baseline can compete) ──
  { q: 'What is Priya allergic to, her peanut allergy?', expected: ['priya-allergy'], kind: 'direct' },
  { q: 'deploy runbook steps: migrate, build, roll api', expected: ['deploy-runbook'], kind: 'direct' },
  { q: 'pgvector cosine distance operator', expected: ['pgvector-fact'], kind: 'direct' },
  { q: "Priya's birthday date in March", expected: ['priya-birthday'], kind: 'direct' },
  { q: 'weekend Eagle Peak hike summit', expected: ['weekend-hike'], kind: 'direct' },
  { q: 'HTTP 418 teapot status code', expected: ['old-fact-http'], kind: 'direct' },
  { q: 'nightly Postgres backup off-site archive', expected: ['backup-procedure'], kind: 'direct' },
  { q: 'renew passport before the fall trip', expected: ['renew-passport'], kind: 'direct' },
  { q: 'finer grind stronger espresso', expected: ['coffee-grind-fact'], kind: 'direct' },
  { q: 'new Thai place team lunch', expected: ['lunch-thai'], kind: 'direct' },

  // ── associative: the answer shares an ENTITY with a lexically-matched seed but
  // ZERO words with the query, so a similarity pass cannot reach it. Each query
  // hooks the "Blue Bottle / café" seed (cafe-with-priya); the answer is one of
  // its graph neighbours (via the shared "Priya" entity), found only by the
  // spreading-activation graph walk from the seed's entities. ──
  { q: 'Heading to Blue Bottle again — what should I be careful not to bring?', expected: ['priya-allergy'], kind: 'associative' },
  { q: 'At the café where we planned the launch, what work did I owe someone?', expected: ['review-pr'], kind: 'associative' },
  { q: 'Prepping for the Blue Bottle meetup — is there a celebration coming up?', expected: ['priya-birthday'], kind: 'associative' },
  { q: 'For our next Blue Bottle sit-down, how should I order for my companion?', expected: ['priya-coffee-order'], kind: 'associative' },
  // Entity-set question: everything connected to the café catch-up — the graph
  // returns the whole neighbourhood a similarity pass never assembles.
  {
    q: 'Pull up everything tied to my Blue Bottle catch-ups.',
    expected: ['cafe-with-priya', 'priya-allergy', 'priya-birthday', 'priya-coffee-order', 'review-pr'],
    kind: 'associative',
  },
];

describe('#148 — graph-walk recall beats pure-vector (Phase-1 exit criterion)', () => {
  const corpus = buildSeedMemories('eval-user');

  it('curates a held-out set of 15–25 Q/A pairs including associative questions', () => {
    expect(QUESTIONS.length).toBeGreaterThanOrEqual(15);
    expect(QUESTIONS.length).toBeLessThanOrEqual(25);
    expect(QUESTIONS.filter((q) => q.kind === 'associative').length).toBeGreaterThanOrEqual(5);
  });

  // AC1: the full read-path SM measurably outscores the vector-only baseline.
  it('the full machine measurably out-recalls the pure-vector baseline', async () => {
    const report = await runEval(corpus, QUESTIONS, 5);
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
    const a = await runEval(corpus, QUESTIONS, 5);
    const b = await runEval(corpus, QUESTIONS, 5);
    expect(b).toEqual(a);
  });
});
