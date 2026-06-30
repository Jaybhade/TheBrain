import { describe, expect, it } from 'vitest';
import { FakeLlmProvider } from './fake.provider.js';

/**
 * Pure unit tests for the fake provider's summarize stage (#97). No DB / network
 * — the deterministic fake must produce a summary that is (a) non-empty for real
 * input, (b) STRICTLY shorter than a multi-sentence source (AC1), and (c) STABLE
 * for the same input so a re-encode hits the content-hash cache (AC2). Real
 * summary quality is the Claude/OpenAI provider's job.
 */
describe('FakeLlmProvider.summarize', () => {
  const provider = new FakeLlmProvider();

  it('AC1: a multi-sentence source yields a non-empty summary strictly shorter than it', async () => {
    const source =
      'I met Priya at the cafe this morning. She told me she is allergic to peanuts. ' +
      'We agreed to meet again next Friday to plan the trip.';
    const summary = await provider.summarize(source);

    expect(summary.length).toBeGreaterThan(0);
    expect(summary.length).toBeLessThan(source.length);
    // First-sentence rendering — faithful, never invented.
    expect(source).toContain(summary);
  });

  it('AC2: the same input always produces the SAME summary (stable hash source)', async () => {
    const source = 'Buy oat milk. Pick up the dry cleaning. Call the dentist on Friday.';
    const a = await provider.summarize(source);
    const b = await provider.summarize(source);
    expect(a).toBe(b);
  });

  it('returns a single-sentence input unchanged (keeps offline recall ANN match)', async () => {
    // The fake hash-embedder needs summary ≈ text for short captures so the
    // identical-text recall tests still match; the first-sentence rule makes a
    // lone sentence its own summary.
    const source = 'Priya is allergic to peanuts';
    expect(await provider.summarize(source)).toBe(source);
  });

  it('returns empty for empty input (no crash)', async () => {
    expect(await provider.summarize('')).toBe('');
    expect(await provider.summarize('   ')).toBe('');
  });
});
