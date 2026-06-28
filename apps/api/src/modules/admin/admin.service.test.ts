import { describe, expect, it } from 'vitest';
import { withTimeout } from './admin.service.js';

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
