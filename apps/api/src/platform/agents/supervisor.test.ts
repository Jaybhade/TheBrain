import type { AgentContract } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from './index.js';
import {
  INTENT_BUDGETS,
  type MnemoState,
  PLANS,
  type SupervisorDeps,
  nextHop,
  runSupervised,
  supervisedCapture,
  supervisedNightly,
} from './supervisor.js';

/**
 * Hermetic tests for the §09.5 supervisor (#238): routing is a PURE state
 * predicate (no model), the per-request budget guard runs first and the run is
 * BOUNDED (never loops → worst case partial). Real agents are not invoked — a fake
 * registry + input mapper stand in, so this is DB/model-free.
 */

function fakeAgent(name: string, tokenBudget = { in: 100, out: 50 }): AgentAdapter {
  const contract = { name, tokenBudget } as unknown as AgentContract;
  return { contract, io: {} as never, run: vi.fn(async () => ({ ran: name })) };
}

function state(over: Partial<MnemoState> = {}): MnemoState {
  return {
    intent: 'ask',
    userId: 'u1',
    payload: {},
    budget: { hopsLeft: 5, tokensLeft: 6000 },
    traceId: 't',
    slots: {},
    partial: false,
    ...over,
  };
}

describe('nextHop (pure routing predicate)', () => {
  it('runs the first unrun plan agent', () => {
    expect(nextHop(state(), ['a', 'b'])).toEqual({ kind: 'run', agent: 'a' });
    expect(nextHop(state({ slots: { a: 1 } }), ['a', 'b'])).toEqual({ kind: 'run', agent: 'b' });
  });

  it('finishes when every plan agent has run', () => {
    expect(nextHop(state({ slots: { a: 1, b: 1 } }), ['a', 'b'])).toEqual({ kind: 'finish' });
  });

  it('guards the budget FIRST — no hops/tokens left ⇒ finish_partial (never a run)', () => {
    expect(nextHop(state({ budget: { hopsLeft: 0, tokensLeft: 6000 } }), ['a'])).toEqual({ kind: 'finish_partial' });
    expect(nextHop(state({ budget: { hopsLeft: 5, tokensLeft: 0 } }), ['a'])).toEqual({ kind: 'finish_partial' });
  });
});

describe('runSupervised', () => {
  function deps(agents: Record<string, AgentAdapter>): SupervisorDeps {
    return { agents, inputFor: (agent, s) => ({ agent, userId: s.userId }) };
  }

  it('runs a multi-agent plan in order, storing each output, and finishes complete', async () => {
    const a = fakeAgent('a');
    const b = fakeAgent('b');
    const result = await runSupervised(deps({ a, b }), { intent: 'ask', userId: 'u1', payload: {} }, ['a', 'b']);
    expect(result.partial).toBe(false);
    expect(result.slots).toEqual({ a: { ran: 'a' }, b: { ran: 'b' } });
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(b.run).toHaveBeenCalledTimes(1);
  });

  it('debits the hop budget per agent', async () => {
    const a = fakeAgent('a');
    const b = fakeAgent('b');
    // ask budget starts at 5 hops; two agents run → 3 left. (asserted via a 3rd agent gate below)
    const result = await runSupervised(deps({ a, b }), { intent: 'ask', userId: 'u1', payload: {} }, ['a', 'b']);
    expect(result.budget.hopsLeft).toBe(INTENT_BUDGETS.ask.hopsLeft - 2);
  });

  it('is BOUNDED under a plan longer than the budget → partial, never loops', async () => {
    // capture budget = 3 hops; a 5-agent plan must stop at 3 and return partial.
    const agents = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((n) => [n, fakeAgent(n)]));
    const result = await runSupervised(deps(agents), { intent: 'capture', userId: 'u1', payload: {} }, [
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(result.partial).toBe(true);
    expect(Object.keys(result.slots)).toHaveLength(INTENT_BUDGETS.capture.hopsLeft); // exactly 3 ran
    expect(agents.e.run).not.toHaveBeenCalled();
  });

  it('skips a planned-but-unwired agent (degrade), advancing rather than hanging', async () => {
    const a = fakeAgent('a');
    // 'ghost' has no adapter in the registry → skipped, then 'a' runs.
    const result = await runSupervised(deps({ a }), { intent: 'ask', userId: 'u1', payload: {} }, ['ghost', 'a']);
    expect(result.partial).toBe(false);
    expect(result.slots.ghost).toBeNull();
    expect(result.slots.a).toEqual({ ran: 'a' });
  });

  it('exposes single-hop production plans (capture/ask/nightly)', () => {
    expect(PLANS.ask).toEqual(['recall']);
    expect(PLANS.capture).toEqual(['encoder']);
    expect(PLANS.nightly).toEqual(['consolidator']);
  });
});

/**
 * The #250 live-flip entries (`supervisedCapture` / `supervisedNightly`) — the
 * worker-side seams that route the async encode + nightly through the supervisor.
 * Tested hermetically with injected fake agents (no DB, no model): the behaviour-
 * parity contract is the assertion — a clean run mirrors the pre-flip inline call,
 * and a failure re-surfaces so pg-boss keeps its durable retry semantics.
 */
describe('supervisedCapture (#250 encode-worker seam)', () => {
  const captureDeps = (agents: Record<string, AgentAdapter>): SupervisorDeps => ({
    agents,
    inputFor: (_agent, s) => s.payload,
  });

  it('resolves (void) when the encoder runs cleanly — parity with the pre-flip inline call', async () => {
    const encoder = fakeAgent('encoder', { in: 700, out: 300 });
    await expect(
      supervisedCapture({ userId: 'u1', payload: { memoryId: 'm1', userId: 'u1' } }, captureDeps({ encoder })),
    ).resolves.toBeUndefined();
    expect(encoder.run).toHaveBeenCalledTimes(1);
  });

  it('RE-THROWS when the encoder degrades, so pg-boss retries exactly as before', async () => {
    // The encoder's `never-drop` policy makes the supervisor catch+degrade rather
    // than rethrow; supervisedCapture re-surfaces that so the durable retry survives.
    const encoder: AgentAdapter = {
      contract: { name: 'encoder', tokenBudget: { in: 700, out: 300 }, onFailure: 'never-drop' } as unknown as AgentContract,
      io: {} as never,
      run: vi.fn(async () => {
        throw new Error('encode boom');
      }),
    };
    await expect(
      supervisedCapture({ userId: 'u1', payload: { memoryId: 'm1', userId: 'u1' } }, captureDeps({ encoder })),
    ).rejects.toThrow(/encoder degraded/);
  });
});

describe('supervisedNightly (#250 consolidation-worker seam)', () => {
  const nightlyDeps = (agents: Record<string, AgentAdapter>): SupervisorDeps => ({
    agents,
    inputFor: (_agent, s) => s.payload,
  });

  it('returns the consolidator result on a clean run — parity with the pre-flip inline call', async () => {
    const result = { shortCircuited: false, alreadyComplete: false, jobsRun: ['J1', 'J2'] };
    const consolidator: AgentAdapter = {
      contract: { name: 'consolidator', tokenBudget: { in: 12000, out: 2000 }, onFailure: 'resume' } as unknown as AgentContract,
      io: {} as never,
      run: vi.fn(async () => result),
    };
    await expect(
      supervisedNightly(
        { userId: 'u1', payload: { userId: 'u1', night: '2026-07-07', now: new Date().toISOString() } },
        nightlyDeps({ consolidator }),
      ),
    ).resolves.toEqual(result);
  });

  it('RE-THROWS on consolidator failure (resume policy) → pg-boss resumes from its cursor', async () => {
    const consolidator: AgentAdapter = {
      contract: { name: 'consolidator', tokenBudget: { in: 12000, out: 2000 }, onFailure: 'resume' } as unknown as AgentContract,
      io: {} as never,
      run: vi.fn(async () => {
        throw new Error('nightly boom');
      }),
    };
    await expect(
      supervisedNightly(
        { userId: 'u1', payload: { userId: 'u1', night: '2026-07-07', now: new Date().toISOString() } },
        nightlyDeps({ consolidator }),
      ),
    ).rejects.toThrow('nightly boom');
  });
});
