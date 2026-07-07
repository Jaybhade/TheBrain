import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemConfigRow } from '../../db/schema.js';

/**
 * Runtime config service (#254) — pure-ish unit tests with the repository mocked
 * (no DB). Proves: DB override wins over the code default; a key with no row uses
 * the default; a stored value that fails its schema falls back to the default
 * (never serves an invalid knob); the short TTL cache is honoured against an
 * INJECTED clock (M10) and busted on `set`.
 */

const repoMock = {
  get: vi.fn<(key: string) => Promise<SystemConfigRow | null>>(),
  list: vi.fn<() => Promise<SystemConfigRow[]>>(),
  set: vi.fn<(key: string, value: unknown, updatedBy: string, now: Date) => Promise<SystemConfigRow>>(),
};

vi.mock('./config.repository.js', () => ({ configRepository: repoMock }));

const { configService, CONFIG_CACHE_TTL_MS } = await import('./config.service.js');

function row(key: string, value: unknown): SystemConfigRow {
  return { key, value, updatedAt: new Date('2026-01-01T00:00:00Z'), updatedBy: 'actor-1' };
}

const T0 = new Date('2026-07-07T12:00:00.000Z');

beforeEach(() => {
  repoMock.get.mockReset();
  repoMock.list.mockReset();
  repoMock.set.mockReset();
  configService.resetCache();
});

afterEach(() => {
  configService.resetCache();
});

describe('configService.get', () => {
  it('returns the code default when no DB row exists', async () => {
    repoMock.get.mockResolvedValue(null);
    const bucket = await configService.get('notifications.tokenBucket', T0);
    expect(bucket).toEqual({ capacity: 6, refillPerHour: 4 });
  });

  it('returns the DB override when a valid row exists', async () => {
    repoMock.get.mockResolvedValue(row('notifications.tokenBucket', { capacity: 2, refillPerHour: 4 }));
    const bucket = await configService.get('notifications.tokenBucket', T0);
    expect(bucket).toEqual({ capacity: 2, refillPerHour: 4 });
  });

  it('falls back to the default when the stored value fails its schema', async () => {
    // capacity 0 violates min(1) — a value that was valid under a looser schema.
    repoMock.get.mockResolvedValue(row('notifications.tokenBucket', { capacity: 0, refillPerHour: 4 }));
    const bucket = await configService.get('notifications.tokenBucket', T0);
    expect(bucket).toEqual({ capacity: 6, refillPerHour: 4 });
  });

  it('caches within the TTL (one DB read) and re-reads after it expires', async () => {
    repoMock.get.mockResolvedValue(row('notifications.tokenBucket', { capacity: 3, refillPerHour: 4 }));

    await configService.get('notifications.tokenBucket', T0);
    // Second read inside the TTL — served from cache, no new DB hit.
    await configService.get('notifications.tokenBucket', new Date(T0.getTime() + CONFIG_CACHE_TTL_MS - 1));
    expect(repoMock.get).toHaveBeenCalledTimes(1);

    // After the TTL, the value is re-read from the DB.
    await configService.get('notifications.tokenBucket', new Date(T0.getTime() + CONFIG_CACHE_TTL_MS + 1));
    expect(repoMock.get).toHaveBeenCalledTimes(2);
  });
});

describe('configService.set', () => {
  it('validates, persists, busts the cache, and returns before/after', async () => {
    repoMock.get.mockResolvedValue(null); // before = default
    repoMock.set.mockResolvedValue(row('notifications.tokenBucket', { capacity: 2, refillPerHour: 4 }));

    const { before, after } = await configService.set(
      'notifications.tokenBucket',
      { capacity: 2, refillPerHour: 4 },
      'actor-1',
      T0,
    );
    expect(before).toEqual({ capacity: 6, refillPerHour: 4 });
    expect(after).toEqual({ capacity: 2, refillPerHour: 4 });
    expect(repoMock.set).toHaveBeenCalledOnce();

    // Cache was primed with the new value — an immediate get is served without a
    // new DB read (the writer sees its own change at once).
    repoMock.get.mockClear();
    const live = await configService.get('notifications.tokenBucket', T0);
    expect(live).toEqual({ capacity: 2, refillPerHour: 4 });
    expect(repoMock.get).not.toHaveBeenCalled();
  });

  it('throws on an invalid value (never persists)', async () => {
    await expect(
      configService.set('notifications.tokenBucket', { capacity: -1, refillPerHour: 4 }, 'actor-1', T0),
    ).rejects.toThrow();
    expect(repoMock.set).not.toHaveBeenCalled();
  });
});
