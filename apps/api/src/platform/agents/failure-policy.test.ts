import type { AgentContract, AgentFailurePolicy } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from './index.js';
import { type SupervisorDeps, runSupervised } from './supervisor.js';

/**
 * Tests for #240 (§Q4, §09.4): the supervisor enforces each agent's declared
 * onFailure policy. `resume` re-throws to the durable layer (pg-boss retries);
 * every other policy is caught → the agent degrades and the job CONTINUES, never
 * tearing down. Fakes only — no DB/model.
 */

function throwingAgent(name: string, onFailure: AgentFailurePolicy): AgentAdapter {
  const contract = { name, tokenBudget: { in: 1, out: 1 }, onFailure } as unknown as AgentContract;
  return { contract, io: {} as never, run: vi.fn(async () => { throw new Error('boom'); }) };
}
function okAgent(name: string): AgentAdapter {
  const contract = { name, tokenBudget: { in: 1, out: 1 }, onFailure: 'degrade' } as unknown as AgentContract;
  return { contract, io: {} as never, run: vi.fn(async () => ({ ran: name })) };
}
const deps = (agents: Record<string, AgentAdapter>): SupervisorDeps => ({ agents, inputFor: () => ({}) });
const job = { intent: 'ask' as const, userId: 'u1', payload: {} };

describe('supervisor failure-policy enforcement', () => {
  it("'resume' RE-THROWS so the durable layer retries (retries never live in agent code)", async () => {
    await expect(
      runSupervised(deps({ a: throwingAgent('a', 'resume') }), job, ['a']),
    ).rejects.toThrow('boom');
  });

  it.each<AgentFailurePolicy>(['degrade', 'fail-quiet', 'flag', 'never-drop'])(
    "'%s' is caught → the agent degrades (null slot, recorded) and the job continues",
    async (policy) => {
      const a = throwingAgent('a', policy);
      const b = okAgent('b');
      const result = await runSupervised(deps({ a, b }), job, ['a', 'b']);
      // No throw; the failing agent degraded, the next agent STILL ran.
      expect(result.slots.a).toBeNull();
      expect(result.degraded).toContain('a');
      expect(result.slots.b).toEqual({ ran: 'b' });
      expect(b.run).toHaveBeenCalledTimes(1);
    },
  );

  it('a fully-successful run records no degradation', async () => {
    const result = await runSupervised(deps({ a: okAgent('a') }), job, ['a']);
    expect(result.degraded).toEqual([]);
    expect(result.slots.a).toEqual({ ran: 'a' });
  });
});
