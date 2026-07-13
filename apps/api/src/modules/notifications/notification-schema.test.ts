import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { notificationSchema } from '@thebrain/types';

/**
 * Contract test for the `triageClass` field added to `notificationSchema` (#297).
 * Pure logic (no DB), so it runs regardless of a reachable Postgres.
 */
describe('notificationSchema.triageClass (#297)', () => {
  const base = {
    id: randomUUID(),
    userId: randomUUID(),
    trigger: 'time' as const,
    title: 'Reminder',
    body: 'body',
    memoryId: null,
    deliverAt: '2026-07-01T12:00:00.000Z',
    deliveredAt: null,
    dismissedAt: null,
    feedbackOutcome: null,
    feedbackAt: null,
  };

  it('accepts a row carrying a triage class', () => {
    const parsed = notificationSchema.parse({ ...base, triageClass: 'TIMELY' });
    expect(parsed.triageClass).toBe('TIMELY');
  });

  it('maps a legacy NULL triage class to null', () => {
    const parsed = notificationSchema.parse({ ...base, triageClass: null });
    expect(parsed.triageClass).toBeNull();
  });

  it('defaults to null when the field is absent (a pre-#297 shape)', () => {
    const parsed = notificationSchema.parse(base);
    expect(parsed.triageClass).toBeNull();
  });

  it('rejects a triage class outside the enum', () => {
    expect(() => notificationSchema.parse({ ...base, triageClass: 'LOUD' })).toThrow();
  });
});
