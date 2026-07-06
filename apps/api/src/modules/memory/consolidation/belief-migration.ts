import type { BeliefStance } from '../llm/provider.js';

/**
 * J5 belief migration (§08.7, ADR-0008) — the pure decision math. Given a stance
 * classification between a stored belief and an incoming one on the same subject,
 * decide what to DO. The one hard rule the whole ticket exists to enforce lives
 * here: **the system never silently overwrites a belief.** A contradiction only
 * supersedes the old belief when the new one is BOTH strictly newer AND at least
 * {@link CONFIDENCE_MARGIN} more confident; otherwise BOTH are kept and the pair
 * is flagged {@link CHANGED_VIEW_TAG} for a future gentle question (§12).
 *
 * This module owns only the deterministic decision; the DB mutations + the model
 * stance call are the J5 job that consumes it.
 */

/** A contradiction supersedes only when the new belief clears this confidence margin. */
export const CONFIDENCE_MARGIN = 0.2;

/** Agreement reinforces the stored belief by this salience increment (capped at 1). */
export const AGREE_SALIENCE_DELTA = 0.1;

/** The `tags[]` marker on a kept-both contradiction — no schema change (§08.7). */
export const CHANGED_VIEW_TAG = 'CHANGED_VIEW';

/** The minimal shape the decision needs about either belief. */
export interface BeliefRef {
  id: string;
  confidence: number;
  createdAtMs: number;
  salience: number;
}

/**
 * What J5 decided to do about one (existing, incoming) pair:
 *  - `reinforce`    — agreement: bump the existing belief's salience;
 *  - `derive`       — refinement: link the incoming to the existing via derived_from;
 *  - `supersede`    — contradiction that cleared the margin: tombstone `oldId`,
 *                     point `superseded_by` at `newId` (reversible, like J1);
 *  - `changed_view` — contradiction WITHOUT the margin: keep both, tag the pair.
 */
export type MigrationAction =
  | { kind: 'reinforce'; beliefId: string; salienceDelta: number }
  | { kind: 'derive'; incomingId: string; sourceId: string }
  | { kind: 'supersede'; oldId: string; newId: string }
  | { kind: 'changed_view'; ids: [string, string] };

/**
 * Decide the migration action for a classified (existing, incoming) pair (§08.7):
 *  - `agree`      → reinforce the stored belief;
 *  - `refine`     → the incoming derives from the stored belief;
 *  - `contradict` → supersede the OLD belief ONLY if the incoming is strictly
 *                   NEWER AND its confidence ≥ existing + {@link CONFIDENCE_MARGIN};
 *                   otherwise keep both and flag CHANGED_VIEW (never a silent
 *                   overwrite). Pure + deterministic.
 */
export function decideMigration(
  existing: BeliefRef,
  incoming: BeliefRef,
  stance: BeliefStance,
): MigrationAction {
  if (stance === 'agree') {
    return { kind: 'reinforce', beliefId: existing.id, salienceDelta: AGREE_SALIENCE_DELTA };
  }
  if (stance === 'refine') {
    return { kind: 'derive', incomingId: incoming.id, sourceId: existing.id };
  }
  // contradict
  const newer = incoming.createdAtMs > existing.createdAtMs;
  const moreConfident = incoming.confidence >= existing.confidence + CONFIDENCE_MARGIN;
  if (newer && moreConfident) {
    return { kind: 'supersede', oldId: existing.id, newId: incoming.id };
  }
  return { kind: 'changed_view', ids: [existing.id, incoming.id] };
}
