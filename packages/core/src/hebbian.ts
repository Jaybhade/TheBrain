/**
 * Hebbian edge dynamics (§08.8, ADR-0008 J4) — the pure math behind nightly link
 * strengthening, decay and pruning of the associative graph's edges. "Cells that
 * fire together wire together": edges between memories that were co-recalled last
 * night get HEAVIER; edges left untouched DECAY; edges that fall below a floor are
 * pruned. All framework-free and deterministic, so the API/workers compute it the
 * same way and unit tests drive it with a frozen clock (invariant §2.6).
 *
 * The graph is the bipartite `memory_entities` edge (memory ↔ entity, #138): a
 * memory's weight to a SHARED entity is what strengthens when two memories that
 * both touch that entity co-activate, so the entity becomes a heavier associative
 * hub between them. The walk (searchByGraph / spreading activation) orders
 * neighbours by these weights, so reinforced associations surface first.
 */

/** Default weight of a freshly-created edge (a never-reinforced association). */
export const DEFAULT_EDGE_WEIGHT = 0.5;

/** Ceiling on an edge weight — a saturated association is at most this strong. */
export const MAX_EDGE_WEIGHT = 1;

/** Hebbian increment added to a co-recalled edge's weight per night (bounded). */
export const HEBBIAN_INCREMENT = 0.1;

/**
 * Multiplicative decay applied to an edge that went a full window untouched: its
 * weight is scaled by this factor. < 1 so unused associations cool over time.
 */
export const EDGE_DECAY_FACTOR = 0.9;

/**
 * Number of nights of no reinforcement after which an edge is due for decay. An
 * edge touched (strengthened) within this window is left alone; one older than it
 * decays. Expressed in nights and applied against an injected `now`.
 */
export const EDGE_DECAY_AFTER_NIGHTS = 7;

/** Milliseconds in one night (day) — the decay window unit. */
const MS_PER_NIGHT = 24 * 60 * 60 * 1000;

/**
 * Edge-weight floor: an edge whose weight is STRICTLY below this is pruned (a
 * decayed-away association is derived data, safely hard-deleted by the nightly
 * job — the sanctioned §2.3 exception, with a logged count). Set below the
 * default so a brand-new, never-reinforced edge is never immediately pruned; only
 * an edge that has decayed repeatedly crosses it.
 */
export const EDGE_PRUNE_FLOOR = 0.2;

/** Clamp a weight into the valid [0, MAX_EDGE_WEIGHT] range. */
function clampWeight(weight: number): number {
  if (weight < 0) return 0;
  if (weight > MAX_EDGE_WEIGHT) return MAX_EDGE_WEIGHT;
  return weight;
}

/**
 * Strengthen an edge that was co-recalled: add {@link HEBBIAN_INCREMENT}, capped
 * at {@link MAX_EDGE_WEIGHT}. Monotonic and bounded — repeated co-activation
 * saturates at the cap rather than growing without limit.
 */
export function strengthenWeight(weight: number): number {
  return clampWeight(weight + HEBBIAN_INCREMENT);
}

/**
 * Decay an edge left untouched: multiply by {@link EDGE_DECAY_FACTOR}. Multiplicative
 * so a strong association fades gracefully rather than dropping by a fixed step.
 */
export function decayWeight(weight: number): number {
  return clampWeight(weight * EDGE_DECAY_FACTOR);
}

/** True iff an edge weight has fallen STRICTLY below the prune floor. */
export function belowFloor(weight: number): boolean {
  return weight < EDGE_PRUNE_FLOOR;
}

/**
 * Is an edge last reinforced at `weightUpdatedAt` DUE for decay as of `now`? True
 * once a full {@link EDGE_DECAY_AFTER_NIGHTS} window has elapsed since it was last
 * touched. `now` is injected so the predicate is deterministic in tests (§2.6).
 */
export function isDueForDecay(weightUpdatedAt: Date, now: Date, nights = EDGE_DECAY_AFTER_NIGHTS): boolean {
  return now.getTime() - weightUpdatedAt.getTime() >= nights * MS_PER_NIGHT;
}
