import type { DigestJob } from './digest-queue.js';

/**
 * Pure digest COALESCER (#118, ADR-0004). The testable core of the morning-slot
 * ping: collapse N overflowed digest items (diverted by the #117 token bucket)
 * for ONE user into a SINGLE push. Pure + deterministic — no DB, no clock, no
 * network — so the "≥70% of a burst collapsed into one digest" AC is a plain
 * unit assertion (N≥2 items ⇒ exactly 1 ping).
 *
 * SCOPE: this is only the shape of the coalesced ping. The drain/schedule/send
 * (which groups by user, fires at 08:30 local, and stays idempotent) lives in
 * `digest-flush-queue.ts`; the 08:30-local math lives in `quiet-hours.ts`.
 */

/** The single coalesced ping built from N digest items for one user. */
export interface CoalescedDigest {
  /** e.g. `"3 updates from TheBrain"` (singular for one). */
  title: string;
  /** A compact newline list of the item titles/bodies. */
  body: string;
  /** How many items were folded into this one ping (= `items.length`). */
  count: number;
}

/**
 * Collapse the digest items into ONE ping. The title carries the count; the body
 * is a compact bulleted summary of each item (its title, and body when it adds
 * information), in the order the items were diverted. Empty input yields a
 * zero-count, empty-body ping — the flush worker never sends that (it only fires
 * when there is at least one pending item), but the function stays total.
 */
export function coalesceDigest(items: DigestJob[]): CoalescedDigest {
  const count = items.length;
  const noun = count === 1 ? 'update' : 'updates';
  const title = `${count} ${noun} from TheBrain`;

  const body = items
    .map((item) => {
      const heading = item.title.trim();
      const detail = item.body.trim();
      // Fold the body in only when it says something the title doesn't.
      return detail && detail !== heading ? `• ${heading}: ${detail}` : `• ${heading}`;
    })
    .join('\n');

  return { title, body, count };
}
