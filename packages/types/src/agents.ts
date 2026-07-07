import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';
import { entitySchema, memoryTypeSchema } from './memory.js';
import { askRequestSchema, askResponseSchema } from './verbs.js';

/**
 * Agent contracts (§09, ADR-0009) — the typed seam every agent is coordinated by.
 *
 * ADR-0009 adopts the §09 supervisor PATTERN: a fixed eight-agent roster, each a
 * bounded job defined by a CONTRACT (input/output shape, model class, token
 * budget, failure policy) rather than a personality. Typed hand-offs are what
 * separate an auditable roster from a "fog of micro-agents" (§09.3). This module
 * is the shared source of truth those contracts live in; the supervisor
 * (#supervisor) validates every hand-off against them and the agent adapters
 * (#wrap-agents) conform the already-built pipelines to them.
 *
 * Only the contract METADATA (class/budget/failure) and the I/O SHAPES live here;
 * the runtime wiring is in `apps/api`. `metacognition` is declared for
 * completeness but DEFERRED in Phase 1 (ADR-0009 §Q2/§Q5) — it lands with the
 * LangGraph `ask_user` loop.
 */

/** The §09.3 roster — eight agents, no more (a new capability fits an existing contract first). */
export const AGENT_NAMES = [
  'encoder',
  'linker',
  'scheduler',
  'triage',
  'recall',
  'consolidator',
  'supervisor',
  'metacognition',
] as const;
export const agentNameSchema = z.enum(AGENT_NAMES);
export type AgentName = z.infer<typeof agentNameSchema>;

/** The plane an agent lives on (§03 topology). Primary plane per agent; ASCII-safe codes. */
export const AGENT_PLANES = ['P00_03', 'P04', 'P05', 'P06', 'P07', 'P08', 'P10'] as const;
export const agentPlaneSchema = z.enum(AGENT_PLANES);
export type AgentPlane = z.infer<typeof agentPlaneSchema>;

/** The model tier an agent requests from the router (§09.8) — a class, never a vendor. */
export const MODEL_CLASSES = ['fast', 'strong'] as const;
export const modelClassSchema = z.enum(MODEL_CLASSES);
export type ModelClass = z.infer<typeof modelClassSchema>;

/**
 * What an agent does when it fails (§09.4, ADR-0009 §Q4). Retries live in the
 * durable layer (pg-boss today), never in agent code — these are the DEGRADE
 * behaviours the supervisor applies:
 *  - `never-drop`   — substitute a low-confidence fallback, never lose the input (Encoder);
 *  - `degrade`      — proceed with partial results, drop the slow branch (Recall);
 *  - `resume`       — let the durable layer retry from a checkpoint (Consolidator);
 *  - `fail-quiet`   — default to the safe/quiet action, never escalate (Triage → digest);
 *  - `flag`         — do nothing risky, flag the item for later (Scheduler → digest);
 *  - `best-effort`  — on budget exhaustion return a partial result, never loop (Supervisor).
 */
export const AGENT_FAILURE_POLICIES = [
  'never-drop',
  'degrade',
  'resume',
  'fail-quiet',
  'flag',
  'best-effort',
] as const;
export const agentFailurePolicySchema = z.enum(AGENT_FAILURE_POLICIES);
export type AgentFailurePolicy = z.infer<typeof agentFailurePolicySchema>;

/** Rough token budget for one invocation (§09.4 per-agent estimates). */
export interface AgentTokenBudget {
  in: number;
  out: number;
}

/** An agent's coordination metadata — the part the supervisor routes/budgets on. */
export interface AgentContract {
  name: AgentName;
  plane: AgentPlane;
  modelClass: ModelClass;
  tokenBudget: AgentTokenBudget;
  onFailure: AgentFailurePolicy;
}

/** An agent's typed I/O — the zod schemas the supervisor validates hand-offs against. */
export interface AgentIO<In extends z.ZodTypeAny = z.ZodTypeAny, Out extends z.ZodTypeAny = z.ZodTypeAny> {
  inputSchema: In;
  outputSchema: Out;
}

// ─────────────────── Per-agent I/O schemas (§09.4 In/Out shapes) ───────────────────
// Modelled from §09.4. Recall reuses the live ask contract; the others are the
// documented shapes the #wrap-agents adapters will validate their delegates against.

/** Encoder (A1): a single capture → typed memory objects. Never drops a capture. */
export const encoderInputSchema = z.object({
  raw: z.string(),
  source: z.string(),
  ts: isoDateTime,
  userId: uuid,
});
export const encoderOutputSchema = z.object({
  objects: z.array(
    z.object({
      type: memoryTypeSchema,
      summary: z.string(),
      entities: z.array(entitySchema),
      salience: z.number().min(0).max(1),
      ttl: isoDateTime.nullable(),
      confidence: z.number().min(0).max(1),
    }),
  ),
});
export const encoderIO: AgentIO = { inputSchema: encoderInputSchema, outputSchema: encoderOutputSchema };

/** Linker (A2): resolve entities, stitch the graph. Idempotent upserts. */
export const linkerInputSchema = z.object({
  memoryIds: z.array(uuid),
  userId: uuid,
});
export const linkerOutputSchema = z.object({
  nodeUpserts: z.number().int().nonnegative(),
  edgeUpserts: z.number().int().nonnegative(),
});
export const linkerIO: AgentIO = { inputSchema: linkerInputSchema, outputSchema: linkerOutputSchema };

/** Scheduler (A3): intent → durable timer. Flags to digest on failure. */
export const schedulerInputSchema = z.object({
  memoryIds: z.array(uuid),
  now: isoDateTime,
  tz: z.string(),
});
export const schedulerOutputSchema = z.object({
  schedules: z.array(z.object({ fireAt: isoDateTime, kind: z.string(), memoryId: uuid })),
});
export const schedulerIO: AgentIO = { inputSchema: schedulerInputSchema, outputSchema: schedulerOutputSchema };

/** Triage (A4): interrupt | digest | silent. Fails quiet (defaults to digest). */
export const triageActionSchema = z.enum(['interrupt', 'digest', 'silent']);
export const triageInputSchema = z.object({
  candidateId: uuid,
  userId: uuid,
});
export const triageOutputSchema = z.object({
  action: triageActionSchema,
  urgency: z.number().min(0).max(1),
  importance: z.number().min(0).max(1),
});
export const triageIO: AgentIO = { inputSchema: triageInputSchema, outputSchema: triageOutputSchema };

/** Recall (A5): plan → retrieve → rerank → grounded answer. Reuses the live ask contract. */
export const recallIO: AgentIO = { inputSchema: askRequestSchema, outputSchema: askResponseSchema };

/** Consolidator (A6): the night shift (§08). Resumable; deltas roll forward on failure. */
export const consolidatorInputSchema = z.object({
  userId: uuid,
  night: z.string(),
});
export const consolidatorOutputSchema = z.object({
  merges: z.number().int().nonnegative(),
  summaries: z.number().int().nonnegative(),
  retiers: z.number().int().nonnegative(),
  insights: z.number().int().nonnegative(),
});
export const consolidatorIO: AgentIO = { inputSchema: consolidatorInputSchema, outputSchema: consolidatorOutputSchema };

/** The typed I/O for every WIRED agent (metacognition/supervisor have no user-data I/O in Phase 1). */
export const AGENT_IO = {
  encoder: encoderIO,
  linker: linkerIO,
  scheduler: schedulerIO,
  triage: triageIO,
  recall: recallIO,
  consolidator: consolidatorIO,
} as const satisfies Partial<Record<AgentName, AgentIO>>;

/**
 * The roster's contracts (§09.3 planes, §09.8 model classes, §09.4 failure
 * policies + token budgets). Frozen — this is the single source of truth the
 * supervisor and adapters read; it is asserted against §09 in the test suite.
 */
export const AGENT_CONTRACTS: Readonly<Record<AgentName, AgentContract>> = Object.freeze({
  encoder: { name: 'encoder', plane: 'P00_03', modelClass: 'fast', tokenBudget: { in: 700, out: 300 }, onFailure: 'never-drop' },
  linker: { name: 'linker', plane: 'P04', modelClass: 'fast', tokenBudget: { in: 500, out: 200 }, onFailure: 'degrade' },
  scheduler: { name: 'scheduler', plane: 'P05', modelClass: 'fast', tokenBudget: { in: 400, out: 150 }, onFailure: 'flag' },
  triage: { name: 'triage', plane: 'P06', modelClass: 'fast', tokenBudget: { in: 350, out: 80 }, onFailure: 'fail-quiet' },
  recall: { name: 'recall', plane: 'P07', modelClass: 'strong', tokenBudget: { in: 4000, out: 600 }, onFailure: 'degrade' },
  consolidator: { name: 'consolidator', plane: 'P08', modelClass: 'strong', tokenBudget: { in: 12000, out: 2000 }, onFailure: 'resume' },
  metacognition: { name: 'metacognition', plane: 'P10', modelClass: 'strong', tokenBudget: { in: 2000, out: 250 }, onFailure: 'fail-quiet' },
  supervisor: { name: 'supervisor', plane: 'P10', modelClass: 'strong', tokenBudget: { in: 800, out: 120 }, onFailure: 'best-effort' },
});
