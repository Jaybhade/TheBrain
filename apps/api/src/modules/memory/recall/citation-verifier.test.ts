import { describe, expect, it, vi } from 'vitest';
import { FakeLlmProvider, type ReconstructEvidence } from '../llm/index.js';
import { reconstruct } from './reconstruct.js';
import { verifyAndFinalize, verifyCitations } from './citation-verifier.js';

/**
 * Hermetic, network-free tests for the §05.5 citation verifier (#144): post-check
 * the reconstructed answer so every `[m-id]` resolves to a supplied candidate and
 * every factual span is cited. An uncited span is a hallucination — strip it; a
 * dangling citation triggers a regenerate; a fully-unsupported answer downgrades
 * to "not sure".
 */

const SUPPLIED = ['m-4471', 'm-3120'];

describe('verifyCitations (pure post-check)', () => {
  it('passes a fully-grounded answer whose every span cites a supplied id', () => {
    const answer = 'Take 5mg not 10mg [m-4471]. Confirmed with the pharmacy [m-3120].';
    const report = verifyCitations(answer, SUPPLIED);
    expect(report.ok).toBe(true);
    expect(report.danglingIds).toEqual([]);
    expect(report.uncitedSpans).toEqual([]);
    expect(report.citedIds).toEqual(['m-4471', 'm-3120']);
    expect(report.strippedAnswer).toBe(answer);
  });

  // AC: an answer citing an id NOT in the supplied set is flagged (→ regenerate).
  it('flags a dangling citation (id not in the supplied set) as a violation', () => {
    const answer = 'The moon is cheese [m-9999]. Take 5mg [m-4471].';
    const report = verifyCitations(answer, SUPPLIED);
    expect(report.ok).toBe(false);
    expect(report.danglingIds).toEqual(['m-9999']);
    // The dangling-only span is dropped; the valid span survives.
    expect(report.strippedAnswer).toContain('[m-4471]');
    expect(report.strippedAnswer).not.toContain('m-9999');
    expect(report.citedIds).toEqual(['m-4471']);
  });

  // AC: an uncited factual claim is stripped.
  it('strips an uncited factual sentence, keeping the cited ones', () => {
    const answer = 'Take 5mg [m-4471]. You should double the dose next week.';
    const report = verifyCitations(answer, SUPPLIED);
    expect(report.ok).toBe(false);
    expect(report.uncitedSpans).toHaveLength(1);
    expect(report.strippedAnswer).toBe('Take 5mg [m-4471].');
    expect(report.citedIds).toEqual(['m-4471']);
  });

  it('keeps a mixed span but drops only its dangling citation token', () => {
    const answer = 'Take 5mg [m-4471] as also noted elsewhere [m-9999].';
    const report = verifyCitations(answer, SUPPLIED);
    expect(report.strippedAnswer).toContain('[m-4471]');
    expect(report.strippedAnswer).not.toContain('m-9999');
    expect(report.citedIds).toEqual(['m-4471']);
  });

  it('reports a fully-uncited answer as unrecoverable (nothing left after strip)', () => {
    const report = verifyCitations('You should double your dose. It will be fine.', SUPPLIED);
    expect(report.ok).toBe(false);
    expect(report.citedIds).toEqual([]);
    expect(report.strippedAnswer.trim()).toBe('');
  });
});

describe('verifyAndFinalize (regenerate-once, else downgrade)', () => {
  const evidence: ReconstructEvidence[] = [
    { id: 'm-4471', summary: 'take 5mg not 10mg in the mornings' },
    { id: 'm-3120', summary: 'called the pharmacy about the refill' },
  ];

  it('accepts a clean answer without regenerating', async () => {
    const out = await verifyAndFinalize({
      query: 'q',
      answer: 'Take 5mg [m-4471].',
      citedIds: ['m-4471'],
      suppliedIds: SUPPLIED,
    });
    expect(out.downgraded).toBe(false);
    expect(out.regenerated).toBe(false);
    expect(out.grounded).toBe(true);
    expect(out.answer).toBe('Take 5mg [m-4471].');
  });

  // AC: a bad citation is regenerated once; a clean regeneration wins.
  it('regenerates ONCE on a violation and takes the clean retry', async () => {
    const regenerate = vi.fn().mockResolvedValue({ answer: 'Take 5mg [m-4471].', citedIds: ['m-4471'] });
    const out = await verifyAndFinalize({
      query: 'q',
      answer: 'The moon is cheese [m-9999].', // dangling → violation
      citedIds: [],
      suppliedIds: SUPPLIED,
      regenerate,
    });
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(out.regenerated).toBe(true);
    expect(out.downgraded).toBe(false);
    expect(out.answer).toBe('Take 5mg [m-4471].');
  });

  it('strips the uncited tail when regeneration still leaves a partial answer', async () => {
    const regenerate = vi
      .fn()
      .mockResolvedValue({ answer: 'Take 5mg [m-4471]. Trust me it is fine.', citedIds: ['m-4471'] });
    const out = await verifyAndFinalize({
      query: 'q',
      answer: 'bad [m-9999].',
      citedIds: [],
      suppliedIds: SUPPLIED,
      regenerate,
    });
    expect(out.regenerated).toBe(true);
    expect(out.downgraded).toBe(false);
    expect(out.grounded).toBe(true);
    expect(out.answer).toBe('Take 5mg [m-4471].');
    expect(out.citedIds).toEqual(['m-4471']);
  });

  // AC: a fully-uncited answer downgrades to "not sure".
  it('downgrades to an honest "not sure" when nothing supportable survives', async () => {
    const regenerate = vi.fn().mockResolvedValue({ answer: 'It will all be fine, trust me.', citedIds: [] });
    const out = await verifyAndFinalize({
      query: 'what dose',
      answer: 'made-up claim [m-9999].',
      citedIds: [],
      suppliedIds: SUPPLIED,
      regenerate,
    });
    expect(out.downgraded).toBe(true);
    expect(out.grounded).toBe(false);
    expect(out.citedIds).toEqual([]);
    expect(out.answer.toLowerCase()).toContain('not sure');
    expect(out.answer).not.toMatch(/\[m-/);
  });

  it('downgrades without a regenerate fn when the answer is unsupportable', async () => {
    const out = await verifyAndFinalize({
      query: 'q',
      answer: 'totally uncited claim.',
      citedIds: [],
      suppliedIds: SUPPLIED,
    });
    expect(out.regenerated).toBe(false);
    expect(out.downgraded).toBe(true);
    expect(out.grounded).toBe(false);
  });

  // AC (hermetic): a fake LLM emitting a bad citation, verified end-to-end.
  it('end-to-end: reconstruct → verify strips a fake bad-citation answer', async () => {
    // A provider whose reconstruct fabricates a citation to an unsupplied id.
    const badProvider = new FakeLlmProvider();
    vi.spyOn(badProvider, 'reconstruct').mockResolvedValue({
      answer: 'The dose is 5mg [m-4471]. Also unrelated [m-0000].',
      citedIds: ['m-4471', 'm-0000'],
    });
    const initial = await reconstruct('what dose', evidence, 'single_answer', { provider: badProvider });

    const out = await verifyAndFinalize({
      query: 'what dose',
      answer: initial.answer,
      citedIds: initial.citedIds,
      suppliedIds: evidence.map((e) => e.id),
    });
    // The m-0000 span is stripped; the grounded m-4471 span survives.
    expect(out.answer).toContain('[m-4471]');
    expect(out.answer).not.toContain('m-0000');
    expect(out.citedIds).toEqual(['m-4471']);
    expect(out.grounded).toBe(true);
  });
});
