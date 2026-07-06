import { describe, expect, it } from 'vitest';
import { FakeLlmProvider } from './fake.provider.js';
import { parseStanceResponse } from './provider.js';

/**
 * Locks the deterministic fake stance classifier (#201, §08.7) the J5 integration
 * test relies on, plus the defensive parser the real providers use.
 */

const fake = new FakeLlmProvider();

describe('FakeLlmProvider.classifyStance', () => {
  it('opposite sentiment → contradict', async () => {
    expect(await fake.classifyStance('I love the gym', 'I dread the gym')).toBe('contradict');
  });

  it('same stance with added detail (superset) → refine', async () => {
    expect(await fake.classifyStance('the gym is good', 'the gym is good especially mornings')).toBe('refine');
  });

  it('same stance, no new detail → agree', async () => {
    expect(await fake.classifyStance('the gym is good', 'the gym is good')).toBe('agree');
    expect(await fake.classifyStance('I like coffee', 'I enjoy coffee')).toBe('agree');
  });
});

describe('parseStanceResponse (defensive)', () => {
  it('extracts the label from a noisy reply', () => {
    expect(parseStanceResponse('Contradict.')).toBe('contradict');
    expect(parseStanceResponse('  refine\n')).toBe('refine');
    expect(parseStanceResponse('agree')).toBe('agree');
  });

  it('falls back to the safe non-destructive default on garbage', () => {
    expect(parseStanceResponse('¯\\_(ツ)_/¯')).toBe('agree');
  });
});
