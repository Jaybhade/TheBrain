import { getLlmProvider } from '../llm/index.js';
import { memoryRepository } from '../memory.repository.js';
import { logger } from '../../../shared/logger.js';
import { type BeliefRef, decideMigration } from './belief-migration.js';

/**
 * J5 belief-migration job (§08.7, ADR-0008) — the orchestration around the pure
 * {@link decideMigration} decision. For each semantic belief created this night
 * (J2 roll-ups + the day's semantic captures), it finds stored beliefs on the
 * same subject (same-entity overlap), asks the model how the new belief relates
 * (`agree | refine | contradict`), and applies the decision:
 *  - agree      → reinforce the stored belief (salience bump);
 *  - refine     → link the incoming to the stored belief via derived_from;
 *  - contradict → supersede the OLD belief ONLY if newer AND ≥0.2 more confident
 *                 (reversible tombstone, like J1); otherwise keep BOTH and tag the
 *                 pair CHANGED_VIEW. The system NEVER silently overwrites a belief.
 *
 * Side effects (load / classify / mutate) are injected so the job is unit-testable
 * offline; production wires the repository + the stance classifier (fake-by-default
 * → deterministic CI). This is the J5 slot the #197 harness invokes.
 */

/** The night's window (matches J1/J2): the last 24h before `now`. */
export const J5_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** A belief with the text the stance classifier needs, plus the decision fields. */
export interface BeliefWithText extends BeliefRef {
  text: string;
}

/** Injected side effects — production wires the repository + stance classifier. */
export interface J5Deps {
  /** The semantic beliefs created this night (the "incoming" beliefs to reconcile). */
  loadNightBeliefs(userId: string, sinceMs: number): Promise<BeliefWithText[]>;
  /**
   * Stored beliefs on the SAME subject as `belief` (same-entity overlap) that are
   * strictly OLDER than it (`created_at < beforeMs`) — the candidates it migrates
   * against. Older-only keeps the reconciliation one-directional + deterministic.
   */
  findConflicts(userId: string, beliefId: string, beforeMs: number): Promise<BeliefWithText[]>;
  classifyStance(existing: string, incoming: string): Promise<import('../llm/provider.js').BeliefStance>;
  /** agree → bump the stored belief's salience (capped at 1). */
  reinforce(beliefId: string, salienceDelta: number): Promise<void>;
  /** refine → append `sourceId` to the incoming belief's derived_from (idempotent). */
  derive(incomingId: string, sourceId: string): Promise<void>;
  /** contradict + margin → tombstone `oldId`, point superseded_by at `newId`. */
  supersede(oldId: string, newId: string, now: Date): Promise<void>;
  /** contradict w/o margin → tag both beliefs CHANGED_VIEW (idempotent). */
  flagChangedView(ids: [string, string], now: Date): Promise<void>;
}

/** What one J5 run did, for the audit log + tests. */
export interface J5Result {
  conflictsExamined: number;
  reinforced: number;
  derived: number;
  superseded: number;
  changedView: number;
}

/**
 * Run J5 belief migration for one user-night. Reconciles each of the night's
 * semantic beliefs against the stored beliefs it conflicts with, applying the
 * §08.7 rules. Deterministic given its injected deps (the stance classifier is
 * fake-by-default). Contradictions never overwrite silently — they either clear
 * the confidence margin (supersede, reversibly) or keep both (CHANGED_VIEW).
 */
export async function runJ5Migration(deps: J5Deps, { userId, now }: { userId: string; now: Date }): Promise<J5Result> {
  const sinceMs = now.getTime() - J5_LOOKBACK_MS;
  const incoming = await deps.loadNightBeliefs(userId, sinceMs);

  const result: J5Result = { conflictsExamined: 0, reinforced: 0, derived: 0, superseded: 0, changedView: 0 };

  for (const belief of incoming) {
    const conflicts = await deps.findConflicts(userId, belief.id, belief.createdAtMs);
    for (const existing of conflicts) {
      result.conflictsExamined += 1;
      const stance = await deps.classifyStance(existing.text, belief.text);
      const action = decideMigration(existing, belief, stance);
      switch (action.kind) {
        case 'reinforce':
          await deps.reinforce(action.beliefId, action.salienceDelta);
          result.reinforced += 1;
          break;
        case 'derive':
          await deps.derive(action.incomingId, action.sourceId);
          result.derived += 1;
          break;
        case 'supersede':
          await deps.supersede(action.oldId, action.newId, now);
          result.superseded += 1;
          break;
        case 'changed_view':
          await deps.flagChangedView(action.ids, now);
          result.changedView += 1;
          break;
      }
    }
  }

  logger.info({ userId, ...result }, 'J5 reconciled beliefs (agree/refine/contradict; never silently overwrite)');
  return result;
}

/**
 * Production J5 deps: the repository loads/mutates and the stance classification
 * runs through the recall LLM (fast intent, fake-by-default → deterministic CI).
 */
export const productionJ5Deps: J5Deps = {
  loadNightBeliefs: (userId, sinceMs) => memoryRepository.loadNightSemanticBeliefs(userId, sinceMs),
  findConflicts: (userId, beliefId, beforeMs) => memoryRepository.findConflictingBeliefs(userId, beliefId, beforeMs),
  classifyStance: (existing, incoming) => getLlmProvider().classifyStance(existing, incoming),
  reinforce: (beliefId, delta) => memoryRepository.reinforceBelief(beliefId, delta),
  derive: (incomingId, sourceId) => memoryRepository.linkDerivedFrom(incomingId, sourceId),
  supersede: (oldId, newId, now) => memoryRepository.tombstoneSuperseded(oldId, newId, now),
  flagChangedView: (ids, now) => memoryRepository.tagChangedView(ids, now),
};

/** The harness entry point (#197 registry): run J5 for a user-night with production deps. */
export function runJ5(ctx: { userId: string; now: Date }): Promise<J5Result> {
  return runJ5Migration(productionJ5Deps, ctx);
}
