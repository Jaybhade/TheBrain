import { afterEach, describe, expect, it } from 'vitest';
import { withTimeout } from './admin.service.js';
import {
  getModelCostStats,
  recordModelCost,
  __resetModelCost,
} from '../../platform/model-router/cost.js';

/**
 * Pure unit tests for the `withTimeout` health-probe helper (#57). No DB is
 * touched — this is exactly why the timeout logic was extracted as a pure,
 * exported function: each acceptance criterion is verifiable in isolation.
 */
describe('withTimeout', () => {
  it('reports ok when the probe resolves within the timeout', async () => {
    // Criterion: a healthy probe → { status: 'ok' }.
    const result = await withTimeout(async () => 'pong', 1000, 'postgres');
    expect(result).toEqual({ status: 'ok' });
  });

  it('reports the thrown message when the probe rejects', async () => {
    // Criterion: a failing service → error: <message>.
    const result = await withTimeout(
      async () => {
        throw new Error('connection refused');
      },
      1000,
      'queue',
    );
    expect(result.status).toContain('error');
    expect(result.status).toContain('connection refused');
  });

  it('reports error: timeout when the probe exceeds the timeout', async () => {
    // Criterion: a hung service → error: timeout (never hangs the request).
    // The probe never resolves; a tiny ms keeps the test fast.
    const result = await withTimeout(() => new Promise<never>(() => {}), 10, 'postgres');
    expect(result).toEqual({ status: 'error: timeout' });
  });
});

/**
 * The `/admin/stats` payload surfaces a `modelCost` aggregate (#107, ADR-0002
 * OQ3) drawn from the same process-local cost reservoir the router records into.
 * `getStats()` itself touches the DB, so we assert the embedded aggregate via its
 * source — `getModelCostStats()` — which `getStats()` returns under `modelCost`.
 */
describe('/admin/stats modelCost aggregate', () => {
  afterEach(() => {
    __resetModelCost();
  });

  it('reflects recorded per-call costs in the modelCost aggregate', () => {
    __resetModelCost();
    recordModelCost({ modelClass: 'fast', cost: 0.002 });
    recordModelCost({ modelClass: 'strong', cost: 0.05 });
    const modelCost = getModelCostStats();
    expect(modelCost.count).toBe(2);
    expect(modelCost.totalUsd).toBeCloseTo(0.052, 12);
    expect(modelCost.perClass.fast.count).toBe(1);
    expect(modelCost.perClass.strong.count).toBe(1);
  });
});
