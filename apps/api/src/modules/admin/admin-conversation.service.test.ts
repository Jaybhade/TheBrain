import { describe, expect, it } from 'vitest';
import { toTurnView } from './admin-conversation.service.js';
import type { OperatorTurnRow } from './admin-conversation.repository.js';

/**
 * Unit tests for the operator conversation redaction projection (#266). Pure, no
 * DB: the privacy fence (§2.2) — a turn citing ANY private memory has its content
 * dropped and `redacted` flagged, exactly as #253 fences private memory content.
 */

const baseTurn: OperatorTurnRow = {
  id: '00000000-0000-0000-0000-000000000001',
  role: 'assistant',
  content: 'the grounded answer',
  citedMemoryIds: [],
  privateCitedMemoryIds: [],
  confidenceBand: 'answer',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

describe('toTurnView — operator conversation redaction (#266)', () => {
  it('passes content through when no cited memory is private', () => {
    const view = toTurnView({
      ...baseTurn,
      citedMemoryIds: ['00000000-0000-0000-0000-0000000000aa'],
      privateCitedMemoryIds: [],
    });
    expect(view.redacted).toBe(false);
    expect(view.content).toBe('the grounded answer');
    expect(view.citedMemories).toEqual([{ id: '00000000-0000-0000-0000-0000000000aa', redacted: false }]);
    expect(view.confidenceBand).toBe('answer');
  });

  it('drops content and flags redacted when ANY cited memory is private', () => {
    const priv = '00000000-0000-0000-0000-0000000000bb';
    const pub = '00000000-0000-0000-0000-0000000000cc';
    const view = toTurnView({
      ...baseTurn,
      citedMemoryIds: [pub, priv],
      privateCitedMemoryIds: [priv],
    });
    expect(view.redacted).toBe(true);
    expect(view.content).toBeNull();
    // Per-citation flags let the UI link the public one and label the private one.
    expect(view.citedMemories).toEqual([
      { id: pub, redacted: false },
      { id: priv, redacted: true },
    ]);
  });

  it('normalizes a user turn role and preserves an empty citation list', () => {
    const view = toTurnView({ ...baseTurn, role: 'user', content: 'my question', confidenceBand: null });
    expect(view.role).toBe('user');
    expect(view.redacted).toBe(false);
    expect(view.content).toBe('my question');
    expect(view.citedMemories).toEqual([]);
    expect(view.confidenceBand).toBeNull();
  });
});
