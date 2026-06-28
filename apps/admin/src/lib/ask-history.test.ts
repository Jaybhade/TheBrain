import { describe, expect, it } from 'vitest';
import type { AskResponse } from '@thebrain/types';
import {
  appendHistory,
  historyToTurns,
  makeEntry,
  ASK_HISTORY_CAP,
  type AskHistoryEntry,
} from './ask-history';

const entry = (id: string): AskHistoryEntry => ({
  id,
  question: `q-${id}`,
  answer: `a-${id}`,
  citationCount: 0,
  timestamp: 0,
});

const response = (answer: string, citationCount: number): AskResponse => ({
  answer,
  confidence: 0.5,
  citations: Array.from({ length: citationCount }, (_, i) => ({
    // Only `citations.length` matters here; the memory shape is incidental.
    memory: {} as AskResponse['citations'][number]['memory'],
    score: i,
  })),
});

describe('appendHistory', () => {
  // Criterion 1: most recent at the bottom (newest last).
  it('appends the newest entry to the end', () => {
    const list = appendHistory(appendHistory([], entry('a')), entry('b'));
    expect(list.map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('returns a new array (does not mutate the input)', () => {
    const orig: AskHistoryEntry[] = [entry('a')];
    const next = appendHistory(orig, entry('b'));
    expect(orig.map((e) => e.id)).toEqual(['a']);
    expect(next).not.toBe(orig);
  });

  // Criterion 5: capped at 50 — the 51st drops the oldest, length stays 50.
  it('caps the list, dropping the oldest entry from the front', () => {
    let list: AskHistoryEntry[] = [];
    for (let i = 0; i < ASK_HISTORY_CAP; i++) {
      list = appendHistory(list, entry(`e${i}`));
    }
    expect(list).toHaveLength(ASK_HISTORY_CAP);

    list = appendHistory(list, entry('e50'));
    expect(list).toHaveLength(ASK_HISTORY_CAP);
    expect(list.map((e) => e.id)).toContain('e1'); // oldest (e0) dropped, e1 kept
    expect(list.map((e) => e.id)).not.toContain('e0');
    expect(list.at(0)?.id).toBe('e1');
    expect(list.at(-1)?.id).toBe('e50'); // newest last
  });

  it('respects a custom cap', () => {
    const list = appendHistory(
      appendHistory(appendHistory([], entry('a')), entry('b')),
      entry('c'),
      2,
    );
    expect(list.map((e) => e.id)).toEqual(['b', 'c']);
  });
});

describe('makeEntry', () => {
  // Criterion 3: each item shows question, answer, citation count, timestamp.
  it('sets citationCount from response.citations.length and carries fields', () => {
    const e = makeEntry('how many?', response('three', 3), 'id-1', 1234);
    expect(e).toEqual({
      id: 'id-1',
      question: 'how many?',
      answer: 'three',
      citationCount: 3,
      timestamp: 1234,
    });
  });

  it('handles zero citations', () => {
    const e = makeEntry('q', response('a', 0), 'id-2', 99);
    expect(e.citationCount).toBe(0);
  });
});

describe('historyToTurns (#55)', () => {
  // Criterion 3: N entries → 2N turns, user-then-assistant, in chronological order.
  it('maps each entry to a user turn then an assistant turn', () => {
    const turns = historyToTurns([entry('a'), entry('b')]);
    expect(turns).toEqual([
      { role: 'user', content: 'q-a' },
      { role: 'assistant', content: 'a-a' },
      { role: 'user', content: 'q-b' },
      { role: 'assistant', content: 'a-b' },
    ]);
  });

  it('produces exactly 2N turns', () => {
    const entries = Array.from({ length: 4 }, (_, i) => entry(`e${i}`));
    expect(historyToTurns(entries)).toHaveLength(8);
  });

  it('respects maxEntries, keeping the most recent entries', () => {
    const entries = Array.from({ length: 8 }, (_, i) => entry(`e${i}`));
    const turns = historyToTurns(entries, 2);
    expect(turns).toHaveLength(4);
    // Most recent two entries (e6, e7) in order.
    expect(turns.map((t) => t.content)).toEqual(['q-e6', 'a-e6', 'q-e7', 'a-e7']);
  });

  it('returns [] for no entries', () => {
    expect(historyToTurns([])).toEqual([]);
  });

  it('uses a default of 5 entries', () => {
    const entries = Array.from({ length: 7 }, (_, i) => entry(`e${i}`));
    expect(historyToTurns(entries)).toHaveLength(10); // last 5 entries → 10 turns
  });
});
