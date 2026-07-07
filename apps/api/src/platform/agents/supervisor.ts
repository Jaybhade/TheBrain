import type { AskResponse } from '@thebrain/types';
import { randomUUID } from 'node:crypto';
import { logger } from '../../shared/logger.js';
import type { ConsolidationRunResult } from '../../modules/memory/consolidation-queue.js';
import { AGENTS, type AgentAdapter } from './index.js';

/**
 * The supervisor (#238, ADR-0009 §Q1, §09.5) — the control-plane router. Given a
 * typed job (one of three intents) it walks a BOUNDED plan of agents, guarding a
 * per-request budget on every hop, and NEVER loops: the worst case is a partial
 * result. Routing is a PURE STATE PREDICATE ({@link nextHop}) — no LLM decides an
 * edge (§09.5), so the trace is explainable and unit-testable without a model.
 * It mirrors the recall state machine's `runPlan` budget/degrade, generalized to
 * the whole roster.
 *
 * Phase-1 plans are single-hop (the encoder is still a monolith that also links,
 * so `capture` is one `encoder` hop, not encoder→linker→scheduler→triage — that
 * full decomposition is a follow-up: `runEncode` fuses gate→summarize→embed→
 * extract→link→score→arm with data dependencies between the stages, so splitting
 * it into separate supervised hops is a larger, behaviour-changing refactor than
 * this ticket's behaviour-preserving flip warrants). The mechanism handles
 * arbitrary-length plans regardless; the multi-hop budget/routing is proven with
 * fake agents in the tests.
 *
 * All three intents are now live-wired: `ask` from the controller
 * ({@link supervisedAsk}); `capture` from the durable encode worker
 * ({@link supervisedCapture}); `nightly` from the consolidation worker
 * ({@link supervisedNightly}). The two worker flips (#250) import THIS module
 * dynamically at the call site to avoid a static import cycle
 * (worker → supervisor → agents/index → worker).
 */

export type Intent = 'capture' | 'ask' | 'nightly';

/** The per-request budget the supervisor debits and guards (§09.5). */
export interface Budget {
  hopsLeft: number;
  tokensLeft: number;
}

/** Default per-intent budgets (§09.5: capture ~3 hops, ask ~5, nightly unbounded/off-peak). */
export const INTENT_BUDGETS: Record<Intent, Budget> = {
  capture: { hopsLeft: 3, tokensLeft: 1_500 },
  ask: { hopsLeft: 5, tokensLeft: 6_000 },
  nightly: { hopsLeft: 32, tokensLeft: Number.MAX_SAFE_INTEGER },
};

/** The ordered agent plan per intent — a bounded DAG (currently single-hop; see header). */
export const PLANS: Record<Intent, readonly string[]> = {
  capture: ['encoder'],
  ask: ['recall'],
  nightly: ['consolidator'],
};

/** The working state that flows through a supervised job. */
export interface MnemoState {
  intent: Intent;
  userId: string;
  payload: unknown;
  budget: Budget;
  traceId: string;
  /** Agent name → its output. An agent present here has run (null = failed-degraded). */
  slots: Record<string, unknown>;
  /** True once the budget was exhausted before the plan finished. */
  partial: boolean;
  /** Agents that FAILED under a non-fatal onFailure policy (§Q4) — degraded, not fatal. */
  degraded: string[];
}

/** A routing decision — the NEXT agent to run, or a terminal state. Pure. */
export type Hop = { kind: 'run'; agent: string } | { kind: 'finish' } | { kind: 'finish_partial' };

/**
 * The routing predicate (§09.5): the budget guard runs FIRST — no budget ⇒
 * `finish_partial` (never a loop). Otherwise the next plan agent that hasn't run;
 * when all have run, `finish`. Pure function of state + plan (no model, no IO).
 */
export function nextHop(state: MnemoState, plan: readonly string[]): Hop {
  if (state.budget.hopsLeft <= 0 || state.budget.tokensLeft <= 0) return { kind: 'finish_partial' };
  const next = plan.find((agent) => !(agent in state.slots));
  return next ? { kind: 'run', agent: next } : { kind: 'finish' };
}

/** Injected side effects — production wires the real registry + input mapping. */
export interface SupervisorDeps {
  agents: Partial<Record<string, AgentAdapter>>;
  /** Build the agent's input from the current state (per-intent, per-agent mapping). */
  inputFor(agent: string, state: MnemoState): unknown;
}

/**
 * Run one supervised job to completion or budget exhaustion. Each hop: guard →
 * debit the agent's contract token budget + one hop → invoke → store the output.
 * ALWAYS terminates: the plan is finite and `hopsLeft` strictly decreases, so the
 * loop is bounded by `min(plan.length, initial hopsLeft)` iterations.
 */
export async function runSupervised(
  deps: SupervisorDeps,
  job: { intent: Intent; userId: string; payload: unknown },
  plan: readonly string[] = PLANS[job.intent],
): Promise<MnemoState> {
  const state: MnemoState = {
    intent: job.intent,
    userId: job.userId,
    payload: job.payload,
    budget: { ...INTENT_BUDGETS[job.intent] },
    traceId: randomUUID(),
    slots: {},
    partial: false,
    degraded: [],
  };

  for (;;) {
    const hop = nextHop(state, plan);
    if (hop.kind === 'finish') return state;
    if (hop.kind === 'finish_partial') {
      state.partial = true;
      logger.warn({ intent: state.intent, traceId: state.traceId }, 'supervisor: budget exhausted → partial');
      return state;
    }

    const agent = deps.agents[hop.agent];
    if (!agent) {
      // Planned-but-unwired agent → skip (degrade), mark it done so we advance.
      state.slots[hop.agent] = null;
      continue;
    }

    // Token pre-guard (#239, §Q3): a hop whose contract cost EXCEEDS the remaining
    // token budget is NOT started — return partial rather than over-run the pool.
    // (hopsLeft is guarded in nextHop.) This is the precise gate the post-hoc
    // tokensLeft check can't give: we never begin a call we can't afford.
    const cost = agent.contract.tokenBudget.in + agent.contract.tokenBudget.out;
    if (cost > state.budget.tokensLeft) {
      state.partial = true;
      logger.warn(
        { agent: hop.agent, intent: state.intent, cost, tokensLeft: state.budget.tokensLeft, traceId: state.traceId },
        'supervisor: next hop exceeds token budget → partial',
      );
      return state;
    }

    // Debit budget BEFORE the call so an over-budget plan can never over-run.
    state.budget.hopsLeft -= 1;
    state.budget.tokensLeft -= cost;
    logger.info(
      {
        agent: hop.agent,
        intent: state.intent,
        hopsLeft: state.budget.hopsLeft,
        tokensLeft: state.budget.tokensLeft,
        traceId: state.traceId,
      },
      'supervisor hop',
    );
    // Apply the agent's declared failure policy (#240, §Q4). `resume` RE-THROWS so
    // the durable layer (pg-boss) retries from its checkpoint — retries live there,
    // never in agent code. Every other policy is caught → record the degradation
    // and CONTINUE, so one non-critical agent never tears down the whole job.
    try {
      state.slots[hop.agent] = await agent.run(deps.inputFor(hop.agent, state));
    } catch (err) {
      if (agent.contract.onFailure === 'resume') {
        logger.warn({ agent: hop.agent, traceId: state.traceId }, 'supervisor: agent failed → resume (rethrow to durable layer)');
        throw err;
      }
      state.slots[hop.agent] = null;
      state.degraded.push(hop.agent);
      logger.warn(
        { agent: hop.agent, policy: agent.contract.onFailure, traceId: state.traceId, err },
        'supervisor: agent failed → degraded per onFailure policy (job continues)',
      );
    }
  }
}

/** Production input mapping: build each agent's input from the job state (per plan). */
function productionInputFor(agent: string, state: MnemoState): unknown {
  switch (agent) {
    case 'recall':
      return { userId: state.userId, ...(state.payload as object) };
    case 'encoder':
    case 'consolidator':
      return state.payload; // payload is already the agent's input shape
    default:
      return state.payload;
  }
}

/** Process-wide production deps — the real registry + input mapping. */
export const productionSupervisorDeps: SupervisorDeps = {
  agents: AGENTS,
  inputFor: productionInputFor,
};

/**
 * Live `ask` entry (#238): route the intent through the supervisor to the recall
 * agent and return its grounded answer. Called from the controller (never from
 * `memoryService`), so there is no supervisor↔service import cycle. Behaviour-
 * preserving — the recall agent delegates to the same `memoryService.ask`.
 */
export async function supervisedAsk(input: { userId: string; payload: unknown }): Promise<AskResponse> {
  const state = await runSupervised(productionSupervisorDeps, { intent: 'ask', ...input });
  const answer = state.slots.recall as AskResponse | null;
  // Recall degraded (its onFailure is 'degrade') or was never reached under budget:
  // return an HONEST empty answer rather than null — never a confident bluff.
  if (!answer) {
    return { answer: 'I could not complete that recall right now.', confidence: 0, citations: [] };
  }
  return answer;
}

/**
 * Live `capture` entry (#250): route the ASYNC encode path through the supervisor
 * (`intent: 'capture'` → encoder agent → `runEncode`). Called ONLY from the
 * durable encode worker — never from `memoryService.capture` (that path stays the
 * instant durable-write + <400ms ACK, untouched). Single-hop today (the encoder
 * is a monolith; see the module header for why full DAG decomposition is
 * deferred), but now budget-guarded and hop-traced like every other intent.
 *
 * Behaviour parity with the pre-flip worker (which called `runEncode` inline and
 * let a throw propagate to pg-boss for retry): the encoder's `never-drop` policy
 * means the supervisor CATCHES its error and degrades rather than rethrowing, so
 * we re-surface that failure here — a degraded encoder RE-THROWS so pg-boss
 * retries with backoff exactly as before. A clean run returns void, identical to
 * the old inline call. `payload` is the encoder's input shape `{ memoryId, userId }`.
 */
export async function supervisedCapture(
  input: { userId: string; payload: unknown },
  deps: SupervisorDeps = productionSupervisorDeps,
): Promise<void> {
  const state = await runSupervised(deps, { intent: 'capture', ...input });
  // Preserve durability: the pre-flip worker let a `runEncode` throw bubble to
  // pg-boss (retry with backoff). The encoder degrades under `never-drop` instead
  // of rethrowing, so re-raise here to keep the durable retry semantics unchanged.
  if (state.degraded.includes('encoder')) {
    throw new Error(`supervised capture: encoder degraded (traceId=${state.traceId})`);
  }
}

/**
 * Live `nightly` entry (#250): route one user-night through the supervisor
 * (`intent: 'nightly'` → consolidator agent → `runConsolidationForUserNight`).
 * Called ONLY from the consolidation worker. Behaviour-preserving: the consolidator's
 * `resume` policy makes the supervisor RE-THROW on failure, so pg-boss retries the
 * night from its persisted resume cursor exactly as the pre-flip inline call did.
 * On success it returns the same `ConsolidationRunResult` the worker logs today.
 * `payload` is the consolidator's input shape `{ userId, night, now: ISO string }`.
 */
export async function supervisedNightly(
  input: { userId: string; payload: unknown },
  deps: SupervisorDeps = productionSupervisorDeps,
): Promise<ConsolidationRunResult> {
  const state = await runSupervised(deps, { intent: 'nightly', ...input });
  const result = state.slots.consolidator as ConsolidationRunResult | null;
  // The consolidator's `resume` policy rethrows on failure (durable retry), so a
  // reached-and-run consolidator always populates its slot. A null slot here means
  // the budget was exhausted before the single hop ran — impossible for the
  // one-hop nightly plan, but we guard defensively rather than assert.
  if (!result) {
    return { shortCircuited: false, alreadyComplete: false, jobsRun: [] };
  }
  return result;
}
