import {
  AGENT_CONTRACTS,
  type AgentContract,
  type AgentIO,
  type AgentName,
  type ModelClass,
  consolidatorIO,
  encoderIO,
  linkerIO,
  recallIO,
  schedulerIO,
  triageIO,
} from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { runEncode } from '../../modules/memory/encode-queue.js';
import { scheduleReminder } from '../../modules/notifications/reminders-queue.js';
import { triage } from '../../modules/notifications/triage.js';
import { memoryRepository } from '../../modules/memory/memory.repository.js';
import { memoryService } from '../../modules/memory/memory.service.js';
import { productionConsolidationDeps, runConsolidationForUserNight } from '../../modules/memory/consolidation-queue.js';

/**
 * Agent adapters (#237, ADR-0009 §Q2) — the uniform, typed seam the supervisor
 * (#238) invokes. Each adapter wraps an ALREADY-BUILT agent (encode pipeline,
 * entity-graph sync, reminders, triage, the recall state machine, the nightly
 * jobs) behind one `run(input)` that validates the contract's zod I/O and carries
 * the agent's model class + failure policy from {@link AGENT_CONTRACTS}. Pure
 * delegation — no behaviour change; this is adaptation, not reimplementation.
 */

/** A uniform, contract-bound handle on one agent. */
export interface AgentAdapter<In = unknown, Out = unknown> {
  readonly contract: AgentContract;
  readonly io: AgentIO;
  run(input: In): Promise<Out>;
}

/**
 * Wrap a delegate with its contract + zod I/O validation. A bad INPUT is a 400
 * (the caller sent the wrong shape); a bad OUTPUT is a 500 (our delegate broke
 * its own contract) — surfaced as `ApiError`, never a raw ZodError.
 */
function defineAgent<In, Out>(
  name: AgentName,
  io: AgentIO,
  delegate: (input: In) => Promise<Out>,
): AgentAdapter<In, Out> {
  const contract = AGENT_CONTRACTS[name];
  return {
    contract,
    io,
    async run(input: In): Promise<Out> {
      const parsedIn = io.inputSchema.safeParse(input);
      if (!parsedIn.success) {
        throw ApiError.badRequest(`Agent ${name}: invalid input`, parsedIn.error.flatten());
      }
      const out = await delegate(parsedIn.data as In);
      const parsedOut = io.outputSchema.safeParse(out);
      if (!parsedOut.success) {
        throw ApiError.internal(`Agent ${name}: produced invalid output`);
      }
      return parsedOut.data as Out;
    },
  };
}

// ─────────────────────────── The six wired agents ──────────────────────────

const encoder = defineAgent<{ memoryId: string; userId: string }, { memoryId: string; encoded: boolean }>(
  'encoder',
  encoderIO,
  async ({ memoryId, userId }) => {
    await runEncode(memoryId, userId);
    return { memoryId, encoded: true };
  },
);

const linker = defineAgent<
  { userId: string; memoryId: string; entities: Parameters<typeof memoryRepository.syncEntityGraph>[2] },
  { synced: boolean }
>('linker', linkerIO, async ({ userId, memoryId, entities }) => {
  await memoryRepository.syncEntityGraph(userId, memoryId, entities);
  return { synced: true };
});

const scheduler = defineAgent<{ memoryId: string; userId: string; deliverAt: string }, { scheduled: boolean }>(
  'scheduler',
  schedulerIO,
  async ({ memoryId, userId, deliverAt }) => {
    scheduleReminder(memoryId, userId, new Date(deliverAt));
    return { scheduled: true };
  },
);

const triageAgent = defineAgent<Parameters<typeof triage>[0], ReturnType<typeof triage>>(
  'triage',
  triageIO,
  async (signals) => triage(signals),
);

const recall = defineAgent<
  { userId: string } & Parameters<typeof memoryService.ask>[1],
  Awaited<ReturnType<typeof memoryService.ask>>
>('recall', recallIO, async (input) => {
  const { userId, ...ask } = input;
  return memoryService.ask(userId, ask);
});

const consolidator = defineAgent<
  { userId: string; night: string; now: string },
  Awaited<ReturnType<typeof runConsolidationForUserNight>>
>('consolidator', consolidatorIO, async ({ userId, night, now }) =>
  runConsolidationForUserNight(productionConsolidationDeps, { userId, night, now: new Date(now) }),
);

/**
 * The wired roster (§09.3) — the six agents that exist as code. `supervisor` and
 * `metacognition` (control-plane) are intentionally ABSENT: the supervisor is
 * built next (#238) and metacognition is deferred (ADR-0009 §Q2/§Q5).
 */
export const AGENTS = {
  encoder,
  linker,
  scheduler,
  triage: triageAgent,
  recall,
  consolidator,
} as const satisfies Partial<Record<AgentName, AgentAdapter>>;

/**
 * The model class an agent runs at (#239, §Q3, §09.8) — read from the CONTRACT,
 * the single source of truth. Call sites request a class from the router; the
 * class is declared here (in the contract), never hard-coded per call. Agents
 * that call no model (linker/scheduler/triage) still declare a class for
 * completeness; only the model-using agents (encoder/recall/consolidator) resolve
 * an actual model from it via the router.
 */
export function modelClassOf(name: AgentName): ModelClass {
  return AGENT_CONTRACTS[name].modelClass;
}
