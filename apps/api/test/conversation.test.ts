import { describe, it, expect } from 'vitest';
import type { ConversationTurn } from '@thebrain/types';
import {
  trimConversationHistory,
  MAX_HISTORY_TURNS,
  HISTORY_CHAR_BUDGET,
} from '../src/modules/memory/conversation.js';

const turn = (i: number, content = `turn-${i}`): ConversationTurn => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  content,
});

describe('trimConversationHistory (#55)', () => {
  // Criterion 2: prepend the last N=5 turns.
  it('keeps only the most recent maxTurns turns', () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i));
    const out = trimConversationHistory(turns);
    expect(out).toHaveLength(MAX_HISTORY_TURNS);
    // Most recent turns, in chronological order.
    expect(out.map((t) => t.content)).toEqual(['turn-7', 'turn-8', 'turn-9', 'turn-10', 'turn-11']);
  });

  it('never returns more than maxTurns', () => {
    const turns = Array.from({ length: 50 }, (_, i) => turn(i));
    expect(trimConversationHistory(turns).length).toBeLessThanOrEqual(MAX_HISTORY_TURNS);
    expect(trimConversationHistory(turns, 3).length).toBeLessThanOrEqual(3);
  });

  // Criterion 4: trim to a token (char) budget, dropping the oldest first.
  it('drops the oldest turns when over the char budget', () => {
    // Five turns of 2000 chars each = 10000 > 6000 budget. Keep the newest
    // that fit: 6000 / 2000 = 3 turns.
    const big = Array.from({ length: 5 }, (_, i) => turn(i, 'x'.repeat(2000)));
    const out = trimConversationHistory(big);
    const totalChars = out.reduce((n, t) => n + t.content.length, 0);
    expect(totalChars).toBeLessThanOrEqual(HISTORY_CHAR_BUDGET);
    expect(out).toHaveLength(3);
  });

  it('honors a custom char budget, never splitting a turn', () => {
    const turns = [turn(0, 'aaa'), turn(1, 'bbb'), turn(2, 'ccc')]; // 3 chars each
    const out = trimConversationHistory(turns, 5, 5); // budget fits one turn only
    expect(out).toHaveLength(1);
    expect(out[0].content).toBe('ccc'); // newest survives, whole
  });

  it('returns [] for undefined', () => {
    expect(trimConversationHistory(undefined)).toEqual([]);
  });

  it('returns [] for an empty array', () => {
    expect(trimConversationHistory([])).toEqual([]);
  });

  it('returns turns under budget unchanged', () => {
    const turns = [turn(0), turn(1)];
    expect(trimConversationHistory(turns)).toEqual(turns);
  });
});
