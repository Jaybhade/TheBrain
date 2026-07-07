import { AGENT_CONTRACTS } from '@thebrain/types';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../shared/http/api-error.js';
import { AGENTS } from './index.js';

/**
 * Tests for the #237 agent adapters: the wired roster, contract metadata carried
 * on each adapter, and I/O validation at the seam. Triage's delegate is a pure
 * function (no DB), so its full run() happy-path is covered here; the DB-backed
 * adapters are covered for the pre-delegate INPUT-validation gate (which fires
 * before any DB call), with end-to-end behaviour proven by the existing agent
 * suites (pure delegation, no behaviour change).
 */

describe('AGENTS registry', () => {
  it('wires exactly the six existing agents (control-plane pair absent)', () => {
    expect(Object.keys(AGENTS).sort()).toEqual(
      ['consolidator', 'encoder', 'linker', 'recall', 'scheduler', 'triage'].sort(),
    );
    expect(AGENTS).not.toHaveProperty('supervisor');
    expect(AGENTS).not.toHaveProperty('metacognition');
  });

  it('carries each agent’s contract (model class + failure policy) from AGENT_CONTRACTS', () => {
    expect(AGENTS.encoder.contract).toBe(AGENT_CONTRACTS.encoder);
    expect(AGENTS.recall.contract.modelClass).toBe('strong');
    expect(AGENTS.triage.contract.onFailure).toBe('fail-quiet');
  });
});

describe('adapter I/O validation', () => {
  it('rejects invalid input with a 400 BEFORE touching the delegate (no DB hit)', async () => {
    // Bad memoryId → validation fails at the seam; runEncode is never called.
    await expect(AGENTS.encoder.run({ memoryId: 'not-a-uuid', userId: 'x' } as never)).rejects.toBeInstanceOf(ApiError);
    // Missing required signals for triage.
    await expect(AGENTS.triage.run({} as never)).rejects.toBeInstanceOf(ApiError);
  });

  it('triage: full run() happy path (pure delegate) → validated {score, class}', async () => {
    const out = await AGENTS.triage.run({ urgency: 0.9, salience: 0.8 });
    expect(out.score).toBeGreaterThan(0);
    expect(['INTERRUPT', 'TIMELY', 'DIGEST', 'SILENT']).toContain(out.class);
  });
});
