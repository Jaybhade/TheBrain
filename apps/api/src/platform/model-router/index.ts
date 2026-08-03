/**
 * Model router core (#105, ADR-0002). A thin TypeScript chokepoint over the
 * existing LLM provider seam (`modules/memory/llm`). Callers request a model
 * CLASS — `fast` or `strong` — never a vendor. Config maps each class to a
 * concrete `{ provider, model, fallback[], max_budget }`, and the router
 * resolves that class to a live {@link LlmProvider} built from the existing
 * provider classes.
 *
 *   caller → router.complete({ class }) → resolve class → { provider, model } → call seam
 *
 * SCOPE (this ticket = router CORE only): the `ModelClass` type, the class→config
 * map, and class→provider/model RESOLUTION through the existing factory, with a
 * FAKE-provider fallback when no API key is present (so dev/CI/tests stay
 * offline). Budget ENFORCEMENT, cost telemetry, the `/admin/stats` cost
 * aggregate and the `users` budget column are SEPARATE downstream tickets
 * (#106/#107/#108) that this issue blocks. `max_budget` is carried in the config
 * map as INERT DATA only — nothing here reads or enforces it yet.
 */
import { env } from '../../config/env.js';
import { logger } from '../../shared/logger.js';
import { isLoopbackUrl } from '../../modules/memory/embedding/ollama.provider.js';
import { getLangfuse, safePayload, safely } from '../observability/langfuse.js';
import type { LlmProvider } from '../../modules/memory/llm/index.js';
import {
  ClaudeProvider,
  FakeLlmProvider,
  OpenAiLlmProvider,
} from '../../modules/memory/llm/index.js';
import {
  BudgetTracker,
  type BudgetRoute,
  defaultBudgetTracker,
  estimateCost,
} from './budget.js';
import { captureModelCost } from './cost.js';

/**
 * The model CLASS a caller requests. The encoder/ingest path (#74) wires to
 * `fast` (the §12 "cardinal sin" guard: never a strong model on ingest); recall
 * wires to `strong`. Callers pick intent, not a vendor.
 */
export type ModelClass = 'fast' | 'strong';

/** A real provider vendor the seam can build (the fake is the offline fallback). */
export type ModelVendor = 'claude' | 'openai' | 'ollama';

/** A single rung in a class's resolution chain: a vendor + the model id to use. */
export interface ModelRung {
  readonly vendor: ModelVendor;
  readonly model: string;
}

/**
 * The hot-swappable config for one class. `model` is the primary rung;
 * `fallback[]` is the ordered chain tried when the primary vendor has no key.
 * `max_budget` is INERT data here (USD/period) — enforcement lands in #106/#107;
 * nothing in this module reads it.
 */
export interface ModelClassConfig {
  readonly model: ModelRung;
  readonly fallback: readonly ModelRung[];
  /** Inert config DATA only — budget enforcement is #106/#107, not this ticket. */
  readonly max_budget: number;
}

/**
 * The class → config map. THIS is the hot-swap point: changing a model is a
 * one-line edit here, with NO call-site change (callers only name a class).
 *
 *   - `fast`   → OpenAI gpt-4o-mini, fallback Claude Haiku — the cheap class.
 *   - `strong` → Claude Sonnet, fallback Claude Opus — the capable class.
 *
 * Model ids follow the repo's existing Claude naming (`claude-haiku-4-5`, see
 * `modules/memory/llm/index.ts`).
 */
export const MODEL_CLASS_CONFIG: Readonly<Record<ModelClass, ModelClassConfig>> = {
  fast: {
    model: { vendor: 'openai', model: 'gpt-4o-mini' },
    fallback: [{ vendor: 'claude', model: 'claude-haiku-4-5' }],
    max_budget: 1, // inert: USD/period — enforced in #106/#107, not here.
  },
  strong: {
    model: { vendor: 'claude', model: 'claude-sonnet-4-5' },
    fallback: [{ vendor: 'claude', model: 'claude-opus-4-1' }],
    max_budget: 10, // inert: USD/period — enforced in #106/#107, not here.
  },
};

/**
 * The API keys the router resolves against. Defaults to the validated process
 * `env`; tests pass an explicit set so class→provider resolution can be driven
 * hermetically (no key → fake) without mutating global env.
 */
export interface ProviderKeys {
  readonly ANTHROPIC_API_KEY?: string;
  readonly OPENAI_API_KEY?: string;
  /**
   * The seam's offline switch (mirrors `getLlmProvider`, #5/#48). `'fake'` FORCES
   * the deterministic fake for EVERY class regardless of which API keys are
   * present — this is how dev/CI/tests stay offline even when a real key sits in
   * the ambient env. ADR-0002 commits the router to "preserve the seam's current
   * behaviour"; honouring this flag is that guarantee.
   */
  readonly LLM_PROVIDER?: 'claude' | 'openai' | 'ollama' | 'fake';
  /**
   * Local-model dev mode. `LLM_PROVIDER=ollama` forces a LOCAL OpenAI-compatible
   * server for EVERY class — the same "force one provider" contract as `'fake'`,
   * but answering with a real model instead of canned text. Cost accounting stays
   * at zero because nothing leaves the box.
   */
  readonly OLLAMA_BASE_URL?: string;
  readonly OLLAMA_LLM_MODEL?: string;
}

/** The outcome of resolving a class: the live provider plus what it resolved TO. */
export interface ResolvedModel {
  readonly class: ModelClass;
  /** The resolved vendor, or `'fake'` when no rung's key was present (offline). */
  readonly vendor: ModelVendor | 'fake';
  /** The model id the provider was built with (empty for the fake). */
  readonly model: string;
  /** The live provider instance to call (built from the existing seam). */
  readonly provider: LlmProvider;
}

/** Build the real provider for a rung, or `undefined` if its key is absent. */
function buildRung(rung: ModelRung, keys: ProviderKeys): LlmProvider | undefined {
  if (rung.vendor === 'claude' && keys.ANTHROPIC_API_KEY) {
    return new ClaudeProvider(keys.ANTHROPIC_API_KEY, rung.model);
  }
  if (rung.vendor === 'openai' && keys.OPENAI_API_KEY) {
    return new OpenAiLlmProvider(keys.OPENAI_API_KEY, rung.model);
  }
  return undefined;
}

/**
 * Resolve a model CLASS to a live provider. Walks the class's chain (primary
 * `model`, then each `fallback` rung in order) and returns the first rung whose
 * vendor key is present; with NO matching key for ANY rung it falls back to the
 * deterministic {@link FakeLlmProvider} so dev/CI/tests run offline (preserving
 * the seam's current behaviour). `keys` defaults to the validated process env.
 */
export function resolve(modelClass: ModelClass, keys: ProviderKeys = env): ResolvedModel {
  const config = MODEL_CLASS_CONFIG[modelClass];

  // Offline switch (seam parity, #5/#48): `LLM_PROVIDER=fake` forces the fake for
  // every class even when a real API key is present — so tests/CI stay offline
  // regardless of ambient keys (ADR-0002: "preserves the seam's current behaviour").
  if (keys.LLM_PROVIDER === 'fake') {
    logger.info({ class: modelClass, vendor: 'fake' }, 'model router forced to fake (LLM_PROVIDER=fake)');
    return { class: modelClass, vendor: 'fake', model: '', provider: new FakeLlmProvider() };
  }

  // Local-model switch: `LLM_PROVIDER=ollama` forces the on-box OpenAI-compatible
  // server for every class, exactly like the `'fake'` short-circuit above but with
  // a real model. Nothing leaves the box on a loopback base URL, so `isThirdParty`
  // is false there and the §2.2 fence lets private memories through; a non-loopback
  // URL re-arms the fence.
  if (keys.LLM_PROVIDER === 'ollama') {
    const baseUrl = keys.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1';
    const model = keys.OLLAMA_LLM_MODEL ?? 'gemma3:4b';
    const isThirdParty = !isLoopbackUrl(baseUrl);
    logger.info(
      { class: modelClass, vendor: 'ollama', model, isThirdParty },
      'model router forced to ollama (LLM_PROVIDER=ollama)',
    );
    return {
      class: modelClass,
      vendor: 'ollama',
      model,
      provider: new OpenAiLlmProvider('ollama', model, { baseUrl, isThirdParty }),
    };
  }

  for (const rung of [config.model, ...config.fallback]) {
    const provider = buildRung(rung, keys);
    if (provider) {
      logger.info(
        { class: modelClass, vendor: rung.vendor, model: rung.model },
        'model router resolved class',
      );
      return { class: modelClass, vendor: rung.vendor, model: rung.model, provider };
    }
  }

  // No key for any rung → deterministic offline fake (CI stays offline).
  logger.info({ class: modelClass, vendor: 'fake' }, 'model router resolved class to fake (no API key)');
  return { class: modelClass, vendor: 'fake', model: '', provider: new FakeLlmProvider() };
}

/**
 * The §12 "cardinal sin" guard (ADR-0002, #108). The INGEST path (the encoder,
 * #74) runs on EVERY capture, so a strong model there is a 10× cost blowout. We
 * hard-wire ingest to the `fast` class as a `const` — this is the SINGLE place
 * the ingest class is named, and it is not a parameter anywhere downstream.
 */
export const INGEST_CLASS = 'fast' as const satisfies ModelClass;

/**
 * Resolve the provider for the INGEST (encoder) path. The class is HARD-WIRED to
 * {@link INGEST_CLASS} (`fast`) and is NOT a parameter — so an ingest caller
 * STRUCTURALLY cannot ask for `strong` (the §12 cardinal sin). The encoder uses
 * ONLY this resolver, never {@link resolve} directly. `keys` defaults to the
 * validated process env; tests inject `{}` to resolve the offline fake.
 */
export function resolveIngest(keys: ProviderKeys = env): ResolvedModel {
  // The class is fixed here — there is no overload that accepts another class.
  return resolve(INGEST_CLASS, keys);
}

/** Arguments to {@link complete}: the requested class plus the seam's `answer` inputs. */
export interface CompleteArgs {
  readonly class: ModelClass;
  readonly query: string;
  readonly contexts: { id: string; text: string }[];
  readonly history?: Parameters<LlmProvider['answer']>[2];
  /**
   * The owner this call is billed to (#106). When set, the router enforces that
   * user's budget cap BEFORE the provider call and records spend AFTER. When
   * OMITTED, budget enforcement is skipped entirely — existing #105 call sites
   * that don't bill a user (and their tests) stay unaffected.
   */
  readonly userId?: string;
  /** The route this call is attributed to for per-route counters. Default `'default'`. */
  readonly route?: BudgetRoute;
  /**
   * INJECTED per-call cost in USD (#106 seam for #107). When omitted, a minimal
   * per-class estimate is used. Tests drive spend over the cap by injecting this.
   */
  readonly cost?: number;
  /**
   * Marks this call as carrying PRIVATE memory content (#325, invariant §2.2).
   * When set, the Langfuse trace's input/output are redacted unconditionally —
   * even on loopback, even with the remote opt-in.
   *
   * Recall does not set it because it pre-filters private memories out of
   * `contexts` upstream (`publicHits` in memory.service.ts), so its prompts carry
   * no private text. Any FUTURE routed call that does handle private content must
   * set this; without it `safePayload`'s unconditional-redaction branch is
   * unreachable and the guarantee is only a comment.
   */
  readonly isPrivate?: boolean;
}

/**
 * The budget tracker {@link complete} enforces against. Defaults to the
 * process-wide DB-backed singleton; injectable so a test can drive a hermetic
 * tracker (fake store) without the production DB.
 */
let activeBudgetTracker: BudgetTracker = defaultBudgetTracker;

/** Override the tracker used by {@link complete} (test seam). Returns the previous one. */
export function setBudgetTracker(tracker: BudgetTracker): BudgetTracker {
  const previous = activeBudgetTracker;
  activeBudgetTracker = tracker;
  return previous;
}

/**
 * Resolve `class` and delegate to the resolved provider's `answer` (the seam's
 * completion entrypoint today; the `LlmProvider` interface has no generic
 * `complete()`). A thin pass-through so future callers request a class and the
 * router picks the model — hot-swappable via {@link MODEL_CLASS_CONFIG}, no
 * call-site change. (Existing recall/encoder call sites are NOT migrated in this
 * ticket — that is follow-up; the router exists alongside `getLlmProvider`.)
 *
 * `keys` defaults to the validated process env (the production path); it is
 * injectable so a test can resolve deterministically (e.g. `{}` → fake) WITHOUT
 * depending on whatever keys happen to be in ambient env — the same contract as
 * {@link resolve}.
 */

/**
 * Emit ONE Langfuse generation for a routed LLM call (#320 stage 2). This is the
 * only instrumentation point needed for LLM telemetry because ADR-0002 makes
 * `complete` the chokepoint every call already passes through.
 *
 * Payloads go through `safePayload`, so memory text is redacted on a remote host
 * and the whole thing is wrapped in `safely` — a tracing failure can never fail
 * or slow a recall.
 */
function traceGeneration(input: {
  modelClass: ModelClass;
  model: string;
  vendor: string;
  route: string;
  userId?: string;
  promptText: string;
  answerText: string;
  costUsd: number;
  latencyMs: number;
  startedAt: Date;
  isPrivate?: boolean;
}): void {
  const lf = getLangfuse();
  if (!lf) return;
  const redact = { isPrivate: input.isPrivate };
  safely(() => {
    const trace = lf.trace({
      name: `llm.${input.modelClass}`,
      userId: input.userId,
      // The trace carries input/output too, not just the child generation —
      // the trace root is what the UI shows first, and leaving them unset
      // renders "this trace didn't receive an input or output" even though the
      // generation underneath has both.
      input: safePayload(input.promptText, redact),
      output: safePayload(input.answerText, redact),
      metadata: { route: input.route, vendor: input.vendor, costUsd: input.costUsd },
    });
    trace.generation({
      name: input.route,
      model: input.model,
      startTime: input.startedAt,
      endTime: new Date(input.startedAt.getTime() + input.latencyMs),
      input: safePayload(input.promptText, redact),
      output: safePayload(input.answerText, redact),
      metadata: {
        modelClass: input.modelClass,
        vendor: input.vendor,
        route: input.route,
        costUsd: input.costUsd,
        latencyMs: input.latencyMs,
      },
    });
  });
}

export async function complete(
  args: CompleteArgs,
  keys: ProviderKeys = env,
): Promise<Awaited<ReturnType<LlmProvider['answer']>>> {
  const { provider, model, vendor } = resolve(args.class, keys);
  const route = args.route ?? 'default';

  // The prompt the provider answers over (query + retrieved contexts) — the
  // input-token source for the cost estimate (#107). Cheap to build; pure string.
  const promptText = [args.query, ...args.contexts.map((c) => c.text)].join('\n');

  // No owner → no billing: skip budget entirely (preserves #105 callers/tests).
  // Cost telemetry is NOT gated on a user (AC1: "each routed call logs a cost"),
  // so we still compute + record + log cost for the unbilled path.
  if (args.userId === undefined) {
    const startedAt = new Date();
    const t0 = performance.now();
    const result = await provider.answer(args.query, args.contexts, args.history);
    const latencyMs = performance.now() - t0;
    const cost = captureModelCost({ modelClass: args.class, model, promptText, answerText: result.answer });
    traceGeneration({
      modelClass: args.class, model, vendor, route, promptText,
      answerText: result.answer, costUsd: cost, latencyMs, startedAt,
      isPrivate: args.isPrivate,
    });
    return result;
  }

  // Budget check runs BEFORE the call, so it must use a pre-call estimate: an
  // injected override (tests drive over the cap), else the flat per-class floor.
  const preCost = args.cost ?? estimateCost(args.class);

  // Reject BEFORE the provider call when this call would breach the cap.
  await activeBudgetTracker.checkBudget(args.userId, route, preCost);

  const startedAt = new Date();
  const t0 = performance.now();
  const result = await provider.answer(args.query, args.contexts, args.history);
  const latencyMs = performance.now() - t0;

  // Compute the REAL per-call cost from token usage × price (#107), record it to
  // the reservoir + structured log. An injected `args.cost` still wins (the #106
  // seam) so callers/tests can force an exact spend; otherwise the computed cost
  // supersedes the flat estimate and feeds #106's budget.
  const computed = captureModelCost({
    modelClass: args.class,
    model,
    promptText,
    answerText: result.answer,
  });
  const spend = args.cost ?? computed;

  traceGeneration({
    modelClass: args.class, model, vendor, route, userId: args.userId, promptText,
    answerText: result.answer, costUsd: spend, latencyMs, startedAt,
    isPrivate: args.isPrivate,
  });

  // Record spend only AFTER a successful provider call (reconciled on threshold-cross).
  await activeBudgetTracker.recordSpend(args.userId, route, spend);
  return result;
}

/** The router's public surface, namespaced for ergonomic `router.complete(...)` calls. */
export const router = { resolve, resolveIngest, complete } as const;
