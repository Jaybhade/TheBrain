import { describe, it, expect } from 'vitest';
import { parseRecallResponse } from '../src/modules/memory/llm/openai.provider.js';

describe('parseRecallResponse — usedIds intersection (§ 13.5)', () => {
  it('keeps only usedIds that are among the provided context ids', () => {
    const text = JSON.stringify({ answer: 'You like tea.', usedIds: ['a', 'b'] });
    const out = parseRecallResponse(text, 'what do I like?', ['a', 'c']);
    expect(out.answer).toBe('You like tea.');
    expect(out.usedIds).toEqual(['a']);
  });

  it('drops a hallucinated id that was never provided', () => {
    const text = JSON.stringify({ answer: 'grounded', usedIds: ['ghost-id'] });
    const out = parseRecallResponse(text, 'q', ['real-1', 'real-2']);
    expect(out.usedIds).toEqual([]);
  });

  it('tolerates JSON wrapped in a fenced code block or surrounding prose', () => {
    const text = 'Here is the result:\n```json\n{"answer":"hi","usedIds":["x"]}\n```';
    const out = parseRecallResponse(text, 'q', ['x', 'y']);
    expect(out.answer).toBe('hi');
    expect(out.usedIds).toEqual(['x']);
  });

  it('ignores non-string entries in usedIds', () => {
    const text = '{"answer":"a","usedIds":["a",1,null,"b"]}';
    const out = parseRecallResponse(text, 'q', ['a', 'b']);
    expect(out.usedIds).toEqual(['a', 'b']);
  });

  it('falls back to raw text + all provided ids when JSON is unparseable', () => {
    const out = parseRecallResponse('not json at all', 'q', ['a', 'b']);
    expect(out.answer).toBe('not json at all');
    expect(out.usedIds).toEqual(['a', 'b']);
  });

  it('uses the don\'t-know fallback when text is empty and unparseable', () => {
    const out = parseRecallResponse('', 'my dog name', ['a']);
    expect(out.answer).toBe('I don\'t have a memory about "my dog name".');
    expect(out.usedIds).toEqual(['a']);
  });
});
