/**
 * Idempotent delivery key (#114, ADR-0004). Every push is keyed by the object
 * that triggered it AND the lead-time index, so retries and multi-lead timers
 * collapse onto one delivery. Format: `notify:{object_id}:{lead_index}`.
 *
 * `lead_index` is the position in the deadline-decay ramp (`[7d, 1d, 3h, 30m]`,
 * §07): the single fire today is always lead 0, but the format already supports
 * multiple leads so #115's ramp slots in without a key-shape change.
 */

/** Build the idempotent delivery key for a notification push. */
export function deliveryKey(objectId: string, leadIndex: number): string {
  return `notify:${objectId}:${leadIndex}`;
}
