/**
 * Encoder version (#103, §04). A single monotonically-increasing integer that
 * identifies the BEHAVIOUR of the encode pipeline (classifier / summary /
 * extraction / scoring stages). Every newly-encoded object is stamped with this
 * value at {@link ../memory/memory.repository.ts#markEncoded}.
 *
 * BUMP this whenever ANY encode stage changes behaviour (a smarter classifier, a
 * new summary prompt, an extra extraction signal). The versioned re-encode
 * backfill (`encoder-backfill-queue.ts`) then re-runs the pipeline over every row
 * with `encoder_version < CURRENT_ENCODER_VERSION`, bumping their stamp — so a
 * shipped improvement propagates across the existing corpus WITHOUT destroying
 * the prior `provenance.history` (§2.3 reversible; the backfill only appends).
 *
 * Existing rows migrate at `encoder_version = 0` (the migration default), which
 * is strictly `< CURRENT_ENCODER_VERSION`, so the first backfill run treats the
 * whole pre-#103 corpus as stale and re-encodes it once.
 *
 * A plain module constant (not env-configurable): it is a property of the DEPLOYED
 * CODE, not a runtime knob — two processes on the same build must agree on it.
 */
export const CURRENT_ENCODER_VERSION = 1;
