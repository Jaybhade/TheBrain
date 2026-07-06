import { describe, expect, it } from 'vitest';
import { AGREE_SALIENCE_DELTA, type BeliefRef, CONFIDENCE_MARGIN, decideMigration } from './belief-migration.js';

/**
 * Hermetic tests for the §08.7 belief-migration decision (#201). The one rule
 * that matters: a contradiction NEVER silently overwrites — it supersedes only
 * when the new belief is BOTH strictly newer AND ≥ CONFIDENCE_MARGIN more
 * confident; otherwise both are kept (CHANGED_VIEW). Pure; no DB/model.
 */

function belief(over: Partial<BeliefRef> & { id: string }): BeliefRef {
  return { confidence: 0.7, createdAtMs: 1000, salience: 0.5, ...over };
}

const OLD = belief({ id: 'old', confidence: 0.7, createdAtMs: 1000 });

describe('decideMigration', () => {
  it('agree → reinforce the stored belief', () => {
    const action = decideMigration(OLD, belief({ id: 'new' }), 'agree');
    expect(action).toEqual({ kind: 'reinforce', beliefId: 'old', salienceDelta: AGREE_SALIENCE_DELTA });
  });

  it('refine → the incoming derives from the stored belief', () => {
    const action = decideMigration(OLD, belief({ id: 'new' }), 'refine');
    expect(action).toEqual({ kind: 'derive', incomingId: 'new', sourceId: 'old' });
  });

  it('contradict + newer + ≥0.2 more confident → supersede the old belief', () => {
    const incoming = belief({ id: 'new', createdAtMs: 2000, confidence: 0.9 }); // 0.9 ≥ 0.7 + 0.2
    expect(decideMigration(OLD, incoming, 'contradict')).toEqual({ kind: 'supersede', oldId: 'old', newId: 'new' });
  });

  it('supersede boundary: exactly +CONFIDENCE_MARGIN clears it (≥, not >)', () => {
    const incoming = belief({ id: 'new', createdAtMs: 2000, confidence: 0.7 + CONFIDENCE_MARGIN });
    expect(decideMigration(OLD, incoming, 'contradict').kind).toBe('supersede');
  });

  it('contradict + newer but NOT confident enough → keep both, CHANGED_VIEW', () => {
    const incoming = belief({ id: 'new', createdAtMs: 2000, confidence: 0.8 }); // only +0.1
    expect(decideMigration(OLD, incoming, 'contradict')).toEqual({ kind: 'changed_view', ids: ['old', 'new'] });
  });

  it('contradict + more confident but OLDER → keep both, CHANGED_VIEW (never overwrite a newer belief)', () => {
    const incoming = belief({ id: 'new', createdAtMs: 500, confidence: 0.95 });
    expect(decideMigration(OLD, incoming, 'contradict').kind).toBe('changed_view');
  });
});
