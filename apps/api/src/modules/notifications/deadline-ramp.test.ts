import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEAD_TIMES_MS,
  WEEK_MS,
  plannedLeads,
  runRampLead,
  urgencyForLeadMs,
} from './deadline-ramp.js';

/**
 * Hermetic tests for the §07.4 deadline-decay ramp (#119, ADR-0004). The ramp
 * math is pure + clock-injectable; the fire handler is exercised with mocked
 * repo/delivery so no DB or network is touched.
 */

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const NOW = new Date('2026-07-06T00:00:00.000Z');

describe('urgencyForLeadMs (§07.4 ramp: 1 − lead/7d)', () => {
  it('ramps 0 → 1 across the four leads', () => {
    expect(urgencyForLeadMs(7 * DAY)).toBeCloseTo(0.0, 6);
    expect(urgencyForLeadMs(1 * DAY)).toBeCloseTo(0.857, 3);
    expect(urgencyForLeadMs(3 * HOUR)).toBeCloseTo(0.982, 3);
    expect(urgencyForLeadMs(30 * MIN)).toBeCloseTo(0.997, 3);
  });

  it('clamps to [0, 1] outside the week window', () => {
    expect(urgencyForLeadMs(8 * DAY)).toBe(0); // beyond a week → floored at 0
    expect(urgencyForLeadMs(0)).toBe(1); // at the deadline → max urgency
  });

  it('uses a one-week denominator', () => {
    expect(WEEK_MS).toBe(7 * DAY);
    expect(LEAD_TIMES_MS).toEqual([7 * DAY, 1 * DAY, 3 * HOUR, 30 * MIN]);
  });
});

describe('plannedLeads (only future pre-deadline leads)', () => {
  it('a week-out deadline arms all four leads, escalating in urgency', () => {
    const leads = plannedLeads(new Date(NOW.getTime() + 10 * DAY), NOW);
    expect(leads.map((l) => l.leadIndex)).toEqual([0, 1, 2, 3]);
    // Urgency strictly increases as the lead shrinks.
    const urgencies = leads.map((l) => l.urgency);
    expect(urgencies).toEqual([...urgencies].sort((a, b) => a - b));
    // Each fires before the deadline, in order.
    expect(leads[0]!.fireAt.getTime()).toBeLessThan(leads[3]!.fireAt.getTime());
  });

  it('a 2-day-out deadline drops the past 7d lead, arms 1d/3h/30m', () => {
    const leads = plannedLeads(new Date(NOW.getTime() + 2 * DAY), NOW);
    expect(leads.map((l) => l.leadIndex)).toEqual([1, 2, 3]);
  });

  it('a deadline < 30m out arms NOTHING (all leads past — caller falls back)', () => {
    expect(plannedLeads(new Date(NOW.getTime() + 20 * MIN), NOW)).toEqual([]);
  });

  it('a past deadline arms nothing', () => {
    expect(plannedLeads(new Date(NOW.getTime() - DAY), NOW)).toEqual([]);
  });
});

// ── fire handler: mock the repo + delivery so runRampLead is hermetic ──
const findByIdMock = vi.fn();
const deliverMock = vi.fn(async () => ({ held: false, delivered: true, devices: 1 }));

vi.mock('../memory/memory.repository.js', () => ({
  memoryRepository: { findById: (...a: unknown[]) => findByIdMock(...a) },
}));
vi.mock('./delivery.js', () => ({ deliverNotification: (...a: unknown[]) => deliverMock(...a) }));

function armedProspective(salience = 0.9) {
  return {
    id: 'm-1',
    userId: 'u-1',
    type: 'prospective',
    status: 'active',
    text: 'submit the grant',
    salience,
    tags: [], // no topic feedback in this unit test → effectiveMultiplier short-circuits to 1
    typeAttrs: { triggerSpec: 'friday', fireState: 'armed' },
  };
}

describe('runRampLead (fire handler)', () => {
  afterEach(() => {
    findByIdMock.mockReset();
    deliverMock.mockClear();
  });

  // AC1: each lead fires at the right urgency → triage class.
  it('fires a high-urgency lead as INTERRUPT for a high-salience intention', async () => {
    findByIdMock.mockResolvedValue(armedProspective(0.9));
    await runRampLead({ memoryId: 'm-1', userId: 'u-1', leadIndex: 3, urgency: 0.997 });
    expect(deliverMock).toHaveBeenCalledOnce();
    const arg = deliverMock.mock.calls[0]![0] as { notificationClass: string; deliveryKey: string };
    expect(arg.notificationClass).toBe('INTERRUPT'); // 0.997 × 0.9 = 0.897 ≥ 0.85
    expect(arg.deliveryKey).toBe('notify:m-1:3'); // idempotent key, lead_index 3
  });

  it('the gentle 7d lead (urgency 0) never rises above SILENT', async () => {
    findByIdMock.mockResolvedValue(armedProspective(0.9));
    await runRampLead({ memoryId: 'm-1', userId: 'u-1', leadIndex: 0, urgency: 0 });
    const arg = deliverMock.mock.calls[0]![0] as { notificationClass: string };
    expect(arg.notificationClass).toBe('SILENT'); // 0 × 0.9 = 0 < 0.25
  });

  // AC1: completed cancels later leads — a non-armed memory no-ops.
  it('does NOT fire when the intention was completed/cancelled (fireState off armed)', async () => {
    findByIdMock.mockResolvedValue({ ...armedProspective(), typeAttrs: { fireState: 'cancelled' } });
    await runRampLead({ memoryId: 'm-1', userId: 'u-1', leadIndex: 1, urgency: 0.857 });
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it('does not fire a tombstoned or missing memory', async () => {
    findByIdMock.mockResolvedValueOnce({ ...armedProspective(), status: 'tombstoned' });
    await runRampLead({ memoryId: 'm-1', userId: 'u-1', leadIndex: 1, urgency: 0.857 });
    findByIdMock.mockResolvedValueOnce(null);
    await runRampLead({ memoryId: 'm-1', userId: 'u-1', leadIndex: 1, urgency: 0.857 });
    expect(deliverMock).not.toHaveBeenCalled();
  });
});
