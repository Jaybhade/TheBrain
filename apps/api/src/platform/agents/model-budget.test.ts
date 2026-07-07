import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_NAMES, type AgentContract, type AgentName, type ModelClass } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from './index.js';
import { modelClassOf } from './index.js';
import { type SupervisorDeps, runSupervised } from './supervisor.js';

/**
 * Tests for #239 (§Q3, §09.8): the model class is TOTAL across the roster and read
 * from the contract, and the supervisor's per-request TOKEN budget is enforced
 * with a pre-guard (an unaffordable hop is never started). No DB/model.
 */

// §09.8 class table — the source of truth every agent's contract must match.
const EXPECTED_CLASS: Record<AgentName, ModelClass> = {
  encoder: 'fast',
  linker: 'fast',
  scheduler: 'fast',
  triage: 'fast',
  recall: 'strong',
  consolidator: 'strong',
  metacognition: 'strong',
  supervisor: 'strong',
};

describe('modelClassOf', () => {
  it('returns the §09.8 class for every roster agent (class lives in the contract)', () => {
    for (const name of AGENT_NAMES) {
      expect(modelClassOf(name)).toBe(EXPECTED_CLASS[name]);
    }
  });
});

describe('supervisor token pre-guard', () => {
  function bigAgent(cost: number): AgentAdapter {
    const contract = { name: 'recall', tokenBudget: { in: cost, out: 0 } } as unknown as AgentContract;
    return { contract, io: {} as never, run: vi.fn(async () => ({ ok: true })) };
  }
  const deps = (agents: Record<string, AgentAdapter>): SupervisorDeps => ({ agents, inputFor: () => ({}) });

  it('does NOT start a hop whose contract cost exceeds the remaining tokens → partial', async () => {
    // ask token budget is 6000; a 10_000-token agent must not run.
    const agent = bigAgent(10_000);
    const result = await runSupervised(deps({ recall: agent }), { intent: 'ask', userId: 'u1', payload: {} }, [
      'recall',
    ]);
    expect(result.partial).toBe(true);
    expect(agent.run).not.toHaveBeenCalled();
    expect(result.budget.tokensLeft).toBeGreaterThanOrEqual(0); // never over-ran the pool
  });

  it('DOES run a hop that fits the budget, debiting its cost', async () => {
    const agent = bigAgent(1_000);
    const result = await runSupervised(deps({ recall: agent }), { intent: 'ask', userId: 'u1', payload: {} }, [
      'recall',
    ]);
    expect(result.partial).toBe(false);
    expect(agent.run).toHaveBeenCalledTimes(1);
    expect(result.budget.tokensLeft).toBe(6_000 - 1_000);
  });
});

describe('no hard-coded vendor/model in the agent layer (§Q3: request a class, not a vendor)', () => {
  it('supervisor.ts and index.ts name no provider SDK or concrete model', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = ['index.ts', 'supervisor.ts'].map((f) => readFileSync(join(here, f), 'utf8')).join('\n');
    // Classes ('fast'/'strong') are fine; concrete vendors/models are not.
    expect(src).not.toMatch(/@anthropic|\bopenai\b|claude-\w|gpt-\d|\bhaiku\b|\bsonnet\b|\bllama\b/i);
  });
});
