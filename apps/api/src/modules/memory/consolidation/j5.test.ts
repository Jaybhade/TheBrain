import { describe, expect, it, vi } from 'vitest';
import type { BeliefStance } from '../llm/provider.js';
import { type BeliefWithText, type J5Deps, runJ5Migration } from './j5.js';

/**
 * Hermetic tests for the §08.7 J5 belief-migration ORCHESTRATION (#201): for each
 * night belief, find conflicts, classify the stance, and apply the decision —
 * reinforce / derive / supersede / changed_view. Side effects (load/classify/
 * mutate) are injected — no DB/model. The decision math + fake classifier have
 * their own suites.
 */

const NOW = new Date('2026-07-07T03:00:00.000Z');

function belief(id: string, over: Partial<BeliefWithText> = {}): BeliefWithText {
  return { id, text: `belief ${id}`, confidence: 0.7, createdAtMs: 2000, salience: 0.5, ...over };
}

function deps(
  incoming: BeliefWithText[],
  conflicts: BeliefWithText[],
  stance: BeliefStance,
): J5Deps & Record<'reinforce' | 'derive' | 'supersede' | 'flagChangedView', ReturnType<typeof vi.fn>> {
  return {
    loadNightBeliefs: async () => incoming,
    findConflicts: async () => conflicts,
    classifyStance: async () => stance,
    reinforce: vi.fn(async () => {}),
    derive: vi.fn(async () => {}),
    supersede: vi.fn(async () => {}),
    flagChangedView: vi.fn(async () => {}),
  } as never;
}

const OLD = belief('old', { confidence: 0.7, createdAtMs: 1000 });

describe('runJ5Migration', () => {
  it('agreement reinforces the stored belief', async () => {
    const d = deps([belief('new')], [OLD], 'agree');
    const result = await runJ5Migration(d, { userId: 'u1', now: NOW });
    expect(result.reinforced).toBe(1);
    expect(d.reinforce).toHaveBeenCalledWith('old', expect.any(Number));
    expect(d.supersede).not.toHaveBeenCalled();
  });

  it('refinement links the incoming to the stored belief', async () => {
    const d = deps([belief('new')], [OLD], 'refine');
    const result = await runJ5Migration(d, { userId: 'u1', now: NOW });
    expect(result.derived).toBe(1);
    expect(d.derive).toHaveBeenCalledWith('new', 'old');
  });

  // AC: contradiction with higher confidence + newer → supersede.
  it('a confident, newer contradiction supersedes the old belief', async () => {
    const d = deps([belief('new', { createdAtMs: 3000, confidence: 0.95 })], [OLD], 'contradict');
    const result = await runJ5Migration(d, { userId: 'u1', now: NOW });
    expect(result.superseded).toBe(1);
    expect(d.supersede).toHaveBeenCalledWith('old', 'new', NOW);
    expect(d.flagChangedView).not.toHaveBeenCalled();
  });

  // AC: contradiction WITHOUT the margin → keep both, CHANGED_VIEW, nothing tombstoned.
  it('a contradiction without the confidence margin keeps both and flags CHANGED_VIEW', async () => {
    const d = deps([belief('new', { createdAtMs: 3000, confidence: 0.75 })], [OLD], 'contradict');
    const result = await runJ5Migration(d, { userId: 'u1', now: NOW });
    expect(result.changedView).toBe(1);
    expect(d.flagChangedView).toHaveBeenCalledWith(['old', 'new'], NOW);
    expect(d.supersede).not.toHaveBeenCalled();
  });

  it('examines every (incoming × conflict) pair and does nothing when there are no conflicts', async () => {
    const d = deps([belief('a'), belief('b')], [], 'agree');
    const result = await runJ5Migration(d, { userId: 'u1', now: NOW });
    expect(result.conflictsExamined).toBe(0);
    expect(d.reinforce).not.toHaveBeenCalled();
  });
});
