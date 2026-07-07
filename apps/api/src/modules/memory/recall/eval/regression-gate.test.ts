import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildSeedMemories } from '../../../../../scripts/seed-data.js';
import { EVAL_QUESTIONS, formatReport, runEval } from './graph-vs-vector.js';

/**
 * #257 — recall-quality REGRESSION GATE (epic #22, §12.4). Turns the hermetic
 * held-out eval into a number CI recomputes on every PR and refuses to let
 * regress. The committed `recall-baseline.json` is the floor; this test fails if
 * any tracked full-machine metric drops below `baseline - epsilon`. Because it is
 * an ordinary Vitest test it runs inside the existing `verify` job (`pnpm test`),
 * so no separate CI infrastructure is needed (M4: `verify` is not a required
 * check, so the gate is ADVISORY until branch protection makes it required — an
 * operator call, flagged in the PR).
 *
 * Same hermetic seam as graph-vs-vector.ts: deterministic fixtures + fake
 * providers, no DB / no network (invariant §2.5), so the gate is a stable floor,
 * not a flake. An IMPROVING PR updates recall-baseline.json in the same reviewed
 * diff (see the harness README); the gate deliberately does NOT auto-ratchet.
 */

/** Shape of the committed baseline file. */
interface RecallBaseline {
  k: number;
  questionCount: number;
  associativeCount: number;
  epsilon: number;
  metrics: {
    recallAtK: number;
    associativeRecallAtK: number;
    answerCorrect: number;
  };
}

const BASELINE_PATH = fileURLToPath(new URL('./recall-baseline.json', import.meta.url));
const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as RecallBaseline;

describe('#257 — recall-quality regression gate', () => {
  const corpus = buildSeedMemories('eval-user');

  it('the committed baseline matches the question set it was measured on', () => {
    // Guards against the baseline drifting out of sync with the corpus/questions
    // without an intentional, reviewed update.
    expect(baseline.k).toBe(5);
    expect(baseline.questionCount).toBe(EVAL_QUESTIONS.length);
    expect(baseline.associativeCount).toBe(
      EVAL_QUESTIONS.filter((q) => q.kind === 'associative').length,
    );
  });

  it('full-machine recall has not regressed below the committed baseline', async () => {
    const report = await runEval(corpus, EVAL_QUESTIONS, baseline.k);
    // Surface the metric line so the number is visible in the run output (AC5).
    console.log(`\n[recall regression gate] epsilon=${baseline.epsilon}\n${formatReport(report)}\n`);

    const floor = (label: keyof RecallBaseline['metrics'], measured: number): void => {
      const min = baseline.metrics[label] - baseline.epsilon;
      expect(
        measured,
        `${label} regressed: ${measured.toFixed(4)} < baseline ${baseline.metrics[label].toFixed(
          4,
        )} - epsilon ${baseline.epsilon} = ${min.toFixed(4)}. ` +
          'If this drop is intentional, update recall-baseline.json + RESULTS.md in this PR.',
      ).toBeGreaterThanOrEqual(min);
    };

    floor('recallAtK', report.full.recallAtK);
    floor('associativeRecallAtK', report.full.associativeRecallAtK);
    floor('answerCorrect', report.full.answerCorrect);
  });

  it('is deterministic: the gate metric is byte-identical across runs', async () => {
    const a = await runEval(corpus, EVAL_QUESTIONS, baseline.k);
    const b = await runEval(corpus, EVAL_QUESTIONS, baseline.k);
    expect(b.full).toEqual(a.full);
  });
});
