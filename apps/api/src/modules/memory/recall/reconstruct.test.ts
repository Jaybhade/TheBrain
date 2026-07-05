import { describe, expect, it, vi } from 'vitest';
import type { ConversationTurn } from '@thebrain/types';
import { FakeLlmProvider, extractCitedIds } from '../llm/index.js';
import type { LlmProvider, ReconstructEvidence } from '../llm/index.js';
import { formatEvidence, reconstruct } from './reconstruct.js';

/**
 * Hermetic, network-free tests for the §05.5 grounded-reconstruction node (#143):
 * synthesize the answer from ONLY the top-k reranked evidence, with a `[m-id]`
 * citation on every factual claim; an empty corpus skips the LLM entirely and
 * invents nothing. Driven by the deterministic FakeLlmProvider.
 */

const EVIDENCE: ReconstructEvidence[] = [
  {
    id: 'm-4471',
    summary: 'Dr Reyes said take 5mg not 10mg in the mornings',
    timestamp: '2026-05-02T09:00:00.000Z',
    raw: 'Dr. Reyes: take 5mg, not 10mg, mornings',
  },
  { id: 'm-3120', summary: 'called the pharmacy about the dosage refill', timestamp: '2026-04-08T12:00:00.000Z' },
];

describe('formatEvidence', () => {
  it('renders a numbered list carrying id, timestamp, summary and optional raw', () => {
    const block = formatEvidence(EVIDENCE);
    expect(block).toContain('[m-4471]');
    expect(block).toContain('[m-3120]');
    expect(block).toContain('2026-05-02');
    expect(block).toContain('Dr Reyes said take 5mg');
    // Optional raw is included verbatim where present, omitted where absent.
    expect(block).toContain('Dr. Reyes: take 5mg, not 10mg, mornings');
    // Numbered list.
    expect(block).toMatch(/^1\./m);
    expect(block).toMatch(/^2\./m);
  });
});

describe('extractCitedIds (grounding — never invents)', () => {
  it('keeps only [id] tokens that are in the provided evidence, deduped in order', () => {
    const answer = 'Take 5mg [m-4471], confirmed with the pharmacy [m-3120]. Also [m-4471].';
    expect(extractCitedIds(answer, ['m-4471', 'm-3120'])).toEqual(['m-4471', 'm-3120']);
  });

  it('drops a hallucinated citation that was never retrieved', () => {
    const answer = 'The moon is made of cheese [m-9999], per your note [m-4471].';
    expect(extractCitedIds(answer, ['m-4471'])).toEqual(['m-4471']);
  });
});

describe('reconstruct node (fake LLM)', () => {
  it('single_answer: answers from evidence with a [m-id] on the factual claim', async () => {
    const out = await reconstruct('what dose did Dr Reyes say', EVIDENCE, 'single_answer', {
      provider: new FakeLlmProvider(),
    });
    expect(out.grounded).toBe(true);
    expect(out.mode).toBe('single_answer');
    expect(out.answer).toContain('[m-4471]');
    // Every cited id is a real piece of provided evidence — nothing invented.
    expect(out.citedIds.every((id) => EVIDENCE.some((e) => e.id === id))).toBe(true);
    expect(out.citedIds).toContain('m-4471');
  });

  it('cluster_summary: rolls up multiple memories, each factual span cited', async () => {
    const out = await reconstruct('what do I know about my meds', EVIDENCE, 'cluster_summary', {
      provider: new FakeLlmProvider(),
    });
    expect(out.mode).toBe('cluster_summary');
    // A roll-up cites every clustered memory.
    expect(out.answer).toContain('[m-4471]');
    expect(out.answer).toContain('[m-3120]');
    expect(out.citedIds).toEqual(['m-4471', 'm-3120']);
  });

  // AC: empty corpus → explicit empty-state, reconstruct skipped, nothing invented (§05.10).
  it('empty evidence → empty-state, the LLM is NEVER called, no citations', async () => {
    const spy = new FakeLlmProvider();
    const reconstructSpy = vi.spyOn(spy, 'reconstruct');
    const out = await reconstruct('anything', [], 'single_answer', { provider: spy });

    expect(reconstructSpy).not.toHaveBeenCalled(); // reconstruct is SKIPPED on empty corpus
    expect(out.grounded).toBe(false);
    expect(out.citedIds).toEqual([]);
    expect(out.answer).toContain('anything'); // explicit empty-state names the query
    // The empty-state answer invents no citation.
    expect(out.answer).not.toMatch(/\[m-/);
  });

  it('passes conversation history through to the provider (context only, #55)', async () => {
    const provider = new FakeLlmProvider();
    const reconstructSpy = vi.spyOn(provider, 'reconstruct');
    const history: ConversationTurn[] = [{ role: 'user', content: 'earlier question' }];
    await reconstruct('follow-up', EVIDENCE, 'single_answer', { provider, history });
    expect(reconstructSpy).toHaveBeenCalledWith('follow-up', EVIDENCE, 'single_answer', history);
  });
});

describe('FakeLlmProvider.reconstruct (deterministic, grounded)', () => {
  it('never cites an id outside the provided evidence', async () => {
    const provider: LlmProvider = new FakeLlmProvider();
    const { answer, citedIds } = await provider.reconstruct('q', EVIDENCE, 'cluster_summary');
    expect(answer).toContain('[m-4471]');
    expect(citedIds.every((id) => EVIDENCE.some((e) => e.id === id))).toBe(true);
  });

  it('is deterministic — identical inputs, identical output', async () => {
    const a = await new FakeLlmProvider().reconstruct('q', EVIDENCE, 'single_answer');
    const b = await new FakeLlmProvider().reconstruct('q', EVIDENCE, 'single_answer');
    expect(a).toEqual(b);
  });
});
