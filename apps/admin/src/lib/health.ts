/**
 * Ops-console health badge mapping (#57). Pure so it's unit-testable apart from
 * the React page. Three visual states:
 *   - `ok`        → live/green,
 *   - `error*`    → red (any `error: <message>` / `error: timeout`),
 *   - `reserved`  → neutral/muted, and labelled so it reads as "not in use"
 *                   rather than a failure. Unknown statuses fall back to neutral.
 */
export type StatusBadge = { color: string; label: string };

export function statusBadge(status: string): StatusBadge {
  if (status === 'ok') return { color: 'var(--live)', label: 'ok' };
  if (status.startsWith('error')) return { color: '#ff4d4d', label: status };
  if (status === 'reserved') return { color: 'var(--muted)', label: 'reserved · not in use' };
  return { color: 'var(--muted)', label: status };
}
