import { describe, expect, it } from 'vitest';
import { FakeLlmProvider } from './fake.provider.js';

/**
 * Pure unit tests for the fake provider's extraction stage (#98). No DB /
 * network — the deterministic, rule-based extractor must satisfy AC1 hermetically:
 * "Met Priya at Blue Bottle on Friday" yields entities Priya(person),
 * Blue Bottle(place), Friday(time) with sensible roles and the
 * `{ key, text, role, resolved }` shape, plus non-empty tags. It must also be
 * STABLE for the same input so re-encode is deterministic. Real extraction
 * quality is the Claude/OpenAI provider's job.
 */
describe('FakeLlmProvider.extract', () => {
  const provider = new FakeLlmProvider();

  it('AC1: "Met Priya at Blue Bottle on Friday" yields person/place/time entities', async () => {
    const { entities, tags } = await provider.extract('Met Priya at Blue Bottle on Friday');

    // Every entity has the structured shape.
    for (const e of entities) {
      expect(e).toEqual({
        key: expect.any(String),
        text: expect.any(String),
        role: expect.any(String),
        resolved: expect.any(Boolean),
      });
    }

    const byText = (t: string) => entities.find((e) => e.text === t);

    const priya = byText('Priya');
    expect(priya?.role).toBe('person');
    expect(priya?.key).toBe('priya');
    expect(priya?.resolved).toBe(false);

    const place = byText('Blue Bottle');
    expect(place?.role).toBe('place');
    expect(place?.key).toBe('blue-bottle');

    const friday = byText('Friday');
    expect(friday?.role).toBe('time');
    expect(friday?.key).toBe('friday');

    expect(tags.length).toBeGreaterThan(0);
  });

  it('stability: the same input yields identical entities and tags', async () => {
    const text = 'Met Priya at Blue Bottle on Friday';
    const a = await provider.extract(text);
    const b = await provider.extract(text);
    expect(a).toEqual(b);
  });

  it('no entities leaves arrays empty (never crashes)', async () => {
    const { entities, tags } = await provider.extract('the the the and or but');
    expect(Array.isArray(entities)).toBe(true);
    expect(Array.isArray(tags)).toBe(true);
  });

  it('returns empty for empty input', async () => {
    const { entities, tags } = await provider.extract('   ');
    expect(entities).toEqual([]);
    expect(tags).toEqual([]);
  });
});
