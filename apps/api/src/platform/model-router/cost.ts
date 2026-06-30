/**
 * Per-call cost computation + telemetry (#107, ADR-0002 "Resolved open question
 * 3"). The model router is the ONE chokepoint where every call's cost is computed
 * — from token usage × a per-model price table — then (a) logged as structured
 * output and recorded into a bounded in-memory reservoir surfaced at
 * `GET /admin/stats`, and (b) fed into #106's `recordSpend` so budget enforcement
 * runs on the real cost instead of the flat `estimateCost` placeholder.
 *
 * Deliberately tiny, mirroring the ack-latency reservoir (#73): a process-local
 * accumulator, no persistence, no external metrics system. A full per-model /
 * per-user cost dashboard is a LATER UX ticket — out of scope here.
 *
 * Two refinements are explicitly deferred:
 *   - Token usage: the `LlmProvider.answer` seam does not report token usage
 *     today (and the fake is free/local), so tokens are ESTIMATED from text
 *     length (see {@link estimateTokens}). Wiring real provider usage through is
 *     a later refinement; the price table + compute are already shaped for it.
 *   - The price table is config DATA (hot-swappable) — a one-line edit here, no
 *     call-site change.
 */
import { logger } from '../../shared/logger.js';
import type { ModelClass } from './index.js';

/**
 * Per-model price in USD PER TOKEN, split into input (prompt) and output
 * (completion). Keyed by the concrete model ids the router resolves to
 * (see `MODEL_CLASS_CONFIG`), with a `default` rung for unknown ids and the
 * offline fake (which is free/local — priced 0 so hermetic runs cost nothing).
 *
 * This is CONFIG: prices are indicative and hot-swappable (a one-line edit), the
 * same altitude as the class→model map. Units are $/token (not $/1K) so the
 * compute is a plain multiply with no scaling factor to forget.
 */
export const MODEL_PRICE_TABLE: Readonly<
  Record<string, { readonly inputUsdPerToken: number; readonly outputUsdPerToken: number }>
> = {
  // OpenAI cheap class. (~$0.15 / $0.60 per 1M tokens → per-token below.)
  'gpt-4o-mini': { inputUsdPerToken: 0.15e-6, outputUsdPerToken: 0.6e-6 },
  // Claude classes (indicative $/1M → $/token).
  'claude-haiku-4-5': { inputUsdPerToken: 1e-6, outputUsdPerToken: 5e-6 },
  'claude-sonnet-4-5': { inputUsdPerToken: 3e-6, outputUsdPerToken: 15e-6 },
  'claude-opus-4-1': { inputUsdPerToken: 15e-6, outputUsdPerToken: 75e-6 },
  // Unknown id / offline fake: free. Keeps CI/tests costing exactly 0 while
  // still recording a (zero) cost sample per call, so telemetry is exercised.
  default: { inputUsdPerToken: 0, outputUsdPerToken: 0 },
};

/** Resolve a model id to its price rung, falling back to the `default` rung. */
function priceFor(model: string): { inputUsdPerToken: number; outputUsdPerToken: number } {
  return MODEL_PRICE_TABLE[model] ?? MODEL_PRICE_TABLE.default!;
}

/**
 * Estimate token count from text length. A documented heuristic — roughly 4
 * characters per token — used because the provider seam reports no real usage
 * today (see module header). Pure; non-positive/empty input → 0 tokens. Real
 * provider-reported usage is the later refinement that supersedes this.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/** Arguments to {@link computeCost}: a resolved model id + its token usage. */
export interface ComputeCostArgs {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Compute the per-call cost in USD: `inputTokens·inPrice + outputTokens·outPrice`
 * over the {@link MODEL_PRICE_TABLE} rung for `model`. Pure. Non-finite/negative
 * token counts are floored to 0 so the result is always a finite, non-negative
 * number (never NaN).
 */
export function computeCost(args: ComputeCostArgs): number {
  const price = priceFor(args.model);
  const inTok = Number.isFinite(args.inputTokens) ? Math.max(0, args.inputTokens) : 0;
  const outTok = Number.isFinite(args.outputTokens) ? Math.max(0, args.outputTokens) : 0;
  return inTok * price.inputUsdPerToken + outTok * price.outputUsdPerToken;
}

/** Bound on retained samples — keeps memory flat under sustained routing. */
export const MODEL_COST_BUFFER_SIZE = 1000;

/** Per-class running tally surfaced inside {@link ModelCostStats}. */
export type PerClassCost = { count: number; totalUsd: number };

/** A point-in-time summary of recent per-call model costs (USD). */
export type ModelCostStats = {
  count: number;
  totalUsd: number;
  perClass: Record<ModelClass, PerClassCost>;
};

// Process-local ring buffer of recent cost samples. `next` is the write cursor;
// once `filled` we overwrite the oldest entry, capping memory at the bound. We
// retain the per-sample class so `perClass` is recomputable over live samples.
interface CostSample {
  modelClass: ModelClass;
  cost: number;
}
const buffer: CostSample[] = [];
let next = 0;

/** Arguments to {@link recordModelCost}: the routed class + its computed cost. */
export interface RecordModelCostArgs {
  readonly modelClass: ModelClass;
  readonly cost: number;
}

/**
 * Record one per-call cost into the reservoir. Non-finite/negative costs are
 * ignored (a defined floor). Mirrors `recordAckLatency`'s ring-buffer eviction.
 */
export function recordModelCost(args: RecordModelCostArgs): void {
  if (!Number.isFinite(args.cost) || args.cost < 0) return;
  const sample: CostSample = { modelClass: args.modelClass, cost: args.cost };
  if (buffer.length < MODEL_COST_BUFFER_SIZE) {
    buffer.push(sample);
  } else {
    buffer[next] = sample;
    next = (next + 1) % MODEL_COST_BUFFER_SIZE;
  }
}

/**
 * Summarise the retained cost samples: total call `count`, `totalUsd`, and a
 * `perClass` breakdown (count + total per model class). Zeroed (but fully keyed)
 * stats when nothing has been recorded yet, so the `/admin/stats` shape is stable.
 */
export function getModelCostStats(): ModelCostStats {
  const perClass: Record<ModelClass, PerClassCost> = {
    fast: { count: 0, totalUsd: 0 },
    strong: { count: 0, totalUsd: 0 },
  };
  let totalUsd = 0;
  for (const { modelClass, cost } of buffer) {
    totalUsd += cost;
    const bucket = perClass[modelClass];
    bucket.count += 1;
    bucket.totalUsd += cost;
  }
  return { count: buffer.length, totalUsd, perClass };
}

/**
 * Compute, record, and LOG the cost of one routed call. Called by the router's
 * `complete()` after a successful provider call. Estimates input tokens from the
 * prompt (query + contexts) and output tokens from the answer, prices them over
 * {@link MODEL_PRICE_TABLE}, records the sample, emits a structured `model.cost`
 * log, and returns the cost so the caller can feed it to #106's `recordSpend`.
 */
export function captureModelCost(input: {
  modelClass: ModelClass;
  model: string;
  promptText: string;
  answerText: string;
}): number {
  const inputTokens = estimateTokens(input.promptText);
  const outputTokens = estimateTokens(input.answerText);
  const cost = computeCost({ model: input.model, inputTokens, outputTokens });
  recordModelCost({ modelClass: input.modelClass, cost });
  // Structured per-call cost log (ADR-0002 OQ3: "log it now").
  logger.info(
    { event: 'model.cost', modelClass: input.modelClass, model: input.model, inputTokens, outputTokens, cost },
    'model router per-call cost',
  );
  return cost;
}

/** Test-only: clear the reservoir so cases run in isolation. */
export function __resetModelCost(): void {
  buffer.length = 0;
  next = 0;
}
