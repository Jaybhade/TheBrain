import {
  AGENT_CONTRACTS,
  AGENT_IO,
  AGENT_NAMES,
  type AgentName,
  type ModelClass,
  type AgentFailurePolicy,
  agentFailurePolicySchema,
  modelClassSchema,
} from '@thebrain/types';
import { describe, expect, it } from 'vitest';

/**
 * Guards the ADR-0009 agent contracts (#236) against the §09 spec: the model
 * class per agent (§09.8) and the failure policy per agent (§09.4) are the
 * load-bearing, source-of-truth values the supervisor routes/budgets on, so they
 * are asserted here rather than trusted. Lives in apps/api (the vitest home;
 * @thebrain/types has no test runner) and imports the contracts as a consumer.
 */

// §09.8 model-class table — the concrete assignment the router resolves.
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

// §09.4 failure policies — what each agent does when it fails.
const EXPECTED_FAILURE: Record<AgentName, AgentFailurePolicy> = {
  encoder: 'never-drop',
  linker: 'degrade',
  scheduler: 'flag',
  triage: 'fail-quiet',
  recall: 'degrade',
  consolidator: 'resume',
  metacognition: 'fail-quiet',
  supervisor: 'best-effort',
};

describe('AGENT_CONTRACTS', () => {
  it('covers exactly the §09.3 roster of eight', () => {
    expect(Object.keys(AGENT_CONTRACTS).sort()).toEqual([...AGENT_NAMES].sort());
    expect(AGENT_NAMES).toHaveLength(8);
  });

  it('assigns each agent the §09.8 model class', () => {
    for (const name of AGENT_NAMES) {
      expect(AGENT_CONTRACTS[name].modelClass).toBe(EXPECTED_CLASS[name]);
      expect(modelClassSchema.safeParse(AGENT_CONTRACTS[name].modelClass).success).toBe(true);
    }
  });

  it('assigns each agent the §09.4 failure policy', () => {
    for (const name of AGENT_NAMES) {
      expect(AGENT_CONTRACTS[name].onFailure).toBe(EXPECTED_FAILURE[name]);
      expect(agentFailurePolicySchema.safeParse(AGENT_CONTRACTS[name].onFailure).success).toBe(true);
    }
  });

  it('gives every agent a positive token budget and a self-consistent name field', () => {
    for (const name of AGENT_NAMES) {
      const c = AGENT_CONTRACTS[name];
      expect(c.name).toBe(name);
      expect(c.tokenBudget.in).toBeGreaterThan(0);
      expect(c.tokenBudget.out).toBeGreaterThan(0);
    }
  });

  it('is frozen (single source of truth — not mutable at runtime)', () => {
    expect(Object.isFrozen(AGENT_CONTRACTS)).toBe(true);
  });
});

describe('AGENT_IO', () => {
  it('provides typed I/O for the six WIRED agents (control-plane pair excluded)', () => {
    expect(Object.keys(AGENT_IO).sort()).toEqual(
      ['consolidator', 'encoder', 'linker', 'recall', 'scheduler', 'triage'].sort(),
    );
  });

  it('recall reuses the live ask contract (round-trips a valid AskRequest)', () => {
    const parsed = AGENT_IO.recall.inputSchema.safeParse({ query: 'what did I decide?' });
    expect(parsed.success).toBe(true);
  });

  it('encoder output rejects an out-of-range salience (schema really validates)', () => {
    const bad = AGENT_IO.encoder.outputSchema.safeParse({
      objects: [{ type: 'episodic', summary: 's', entities: [], salience: 2, ttl: null, confidence: 0.5 }],
    });
    expect(bad.success).toBe(false);
  });
});
