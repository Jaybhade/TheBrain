import { afterEach, describe, expect, it } from 'vitest';
import {
  MODEL_COST_BUFFER_SIZE,
  MODEL_PRICE_TABLE,
  computeCost,
  estimateTokens,
  getModelCostStats,
  recordModelCost,
  __resetModelCost,
} from './cost.js';

/**
 * Hermetic, network-free unit tests for per-call cost (#107, ADR-0002 OQ3): the
 * token-length estimate, `computeCost` over the price table, and the bounded cost
 * reservoir (record / getStats / reset) — mirroring the ack-latency tests (#73).
 */
describe('estimateTokens', () => {
  it('returns 0 for empty input (a defined floor)', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('estimates ~ceil(chars/4) tokens', () => {
    expect(estimateTokens('abcd')).toBe(1); // 4 chars → 1 token
    expect(estimateTokens('abcde')).toBe(2); // 5 chars → ceil(1.25)
    expect(estimateTokens('a'.repeat(40))).toBe(10);
  });
});

describe('computeCost', () => {
  it('prices input + output tokens over the model rung', () => {
    const price = MODEL_PRICE_TABLE['gpt-4o-mini']!;
    const cost = computeCost({ model: 'gpt-4o-mini', inputTokens: 1000, outputTokens: 500 });
    expect(cost).toBeCloseTo(1000 * price.inputUsdPerToken + 500 * price.outputUsdPerToken, 12);
  });

  it('falls back to the default (free) rung for an unknown / fake model', () => {
    // Unknown id and the offline fake (model id '') both hit the 0-priced default.
    expect(computeCost({ model: 'who-knows', inputTokens: 1000, outputTokens: 1000 })).toBe(0);
    expect(computeCost({ model: '', inputTokens: 1000, outputTokens: 1000 })).toBe(0);
  });

  it('floors non-finite / negative token counts to 0 (never NaN)', () => {
    expect(computeCost({ model: 'gpt-4o-mini', inputTokens: Number.NaN, outputTokens: -5 })).toBe(0);
  });

  it('prices strong-class models above the cheap class for equal usage', () => {
    const fast = computeCost({ model: 'gpt-4o-mini', inputTokens: 1000, outputTokens: 1000 });
    const strong = computeCost({ model: 'claude-sonnet-4-5', inputTokens: 1000, outputTokens: 1000 });
    expect(strong).toBeGreaterThan(fast);
  });
});

describe('model-cost reservoir', () => {
  afterEach(() => {
    __resetModelCost();
  });

  it('reports zeroed but fully-keyed stats when nothing has been recorded', () => {
    expect(getModelCostStats()).toEqual({
      count: 0,
      totalUsd: 0,
      perClass: { fast: { count: 0, totalUsd: 0 }, strong: { count: 0, totalUsd: 0 } },
    });
  });

  it('aggregates count, total, and per-class breakdown', () => {
    recordModelCost({ modelClass: 'fast', cost: 0.001 });
    recordModelCost({ modelClass: 'fast', cost: 0.003 });
    recordModelCost({ modelClass: 'strong', cost: 0.02 });
    const stats = getModelCostStats();
    expect(stats.count).toBe(3);
    expect(stats.totalUsd).toBeCloseTo(0.024, 12);
    expect(stats.perClass.fast).toEqual({ count: 2, totalUsd: 0.004 });
    expect(stats.perClass.strong).toEqual({ count: 1, totalUsd: 0.02 });
  });

  it('ignores non-finite / negative costs', () => {
    recordModelCost({ modelClass: 'fast', cost: Number.NaN });
    recordModelCost({ modelClass: 'fast', cost: -1 });
    expect(getModelCostStats().count).toBe(0);
  });

  it('caps the ring buffer at the bound (oldest samples evicted)', () => {
    const overflow = MODEL_COST_BUFFER_SIZE + 1;
    for (let i = 0; i < overflow; i++) recordModelCost({ modelClass: 'fast', cost: 0.001 });
    expect(getModelCostStats().count).toBe(MODEL_COST_BUFFER_SIZE);
  });
});
