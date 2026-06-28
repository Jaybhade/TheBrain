import { describe, expect, it } from 'vitest';
import { statusBadge } from './health.js';

/**
 * Pure mapping from a service status string to its ops-console badge (#57).
 * Colour-coding is verified here; the page's render/iteration is covered by
 * type-check + build.
 */
describe('statusBadge', () => {
  it('maps ok to the live/green colour', () => {
    const badge = statusBadge('ok');
    expect(badge.color).toBe('var(--live)');
    expect(badge.label).toBe('ok');
  });

  it('maps any error* status to red', () => {
    expect(statusBadge('error: timeout').color).toBe('#ff4d4d');
    expect(statusBadge('error: connection refused').color).toBe('#ff4d4d');
  });

  it('maps reserved to a neutral/muted colour distinct from ok and error', () => {
    const badge = statusBadge('reserved');
    expect(badge.color).toBe('var(--muted)');
    expect(badge.color).not.toBe('var(--live)');
    expect(badge.color).not.toBe('#ff4d4d');
    // Reads as "reserved / not in use", never a failure.
    expect(badge.label.toLowerCase()).toContain('reserved');
  });

  it('treats unknown statuses as neutral', () => {
    expect(statusBadge('something-else').color).toBe('var(--muted)');
  });
});
