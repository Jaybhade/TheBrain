/**
 * Encoder attention gate (#101, §04.4): keep the corpus clean by dropping pure
 * noise and folding obvious duplicates — but with a hard "WHEN IN DOUBT, KEEP"
 * bias. Only a CLEAR self-cancel command or a CLEAR near-duplicate (cosine ≥
 * 0.94) is removed (reversibly, via tombstone — never a hard delete). Everything
 * borderline is KEPT and tagged `low_confidence` so a real memory is never
 * silently lost.
 *
 * This file holds the PURE, in-process helpers (text classifier + cosine) so
 * they are unit-testable without a DB; the stage that wires them to the
 * repository (tombstone + salience bump) lives in `encode-queue.ts`. Pure +
 * in-process means NO off-box call and so NO #112 privacy fence is needed.
 *
 * Text-only (#46): VAD/audio sub-rules are explicitly out of scope here.
 */

/** Tag appended to a kept-but-uncertain capture so downstream ranking can discount it. */
export const LOW_CONFIDENCE_TAG = 'low_confidence';

/** Near-duplicate cosine threshold (§04.4): at/above this two captures fold to one. */
export const NEAR_DUP_COSINE_THRESHOLD = 0.94;

/** Near-duplicate time window: only captures within this many ms of each other fold. */
export const NEAR_DUP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes.

/**
 * Self-cancel commands. Deliberately TIGHT and anchored to the whole (trimmed)
 * utterance: a self-cancel is a short command the user spoke to undo their last
 * capture, NOT a memory that happens to contain the word "scratch". We match the
 * normalized text against these exact command forms (optionally with trailing
 * filler like "please"/punctuation) so "scratch that itch on my back" — a real
 * memory — does NOT trip the rule. Keep this list conservative: a false positive
 * here destroys a real memory, which the keep-when-in-doubt bias forbids.
 */
const SELF_CANCEL_PATTERNS: RegExp[] = [
  /^scratch that$/,
  /^never ?mind$/,
  /^delete that$/,
  /^ignore that$/,
  /^forget (that|it)$/,
  /^cancel that$/,
  /^undo that$/,
  /^disregard that$/,
];

/**
 * Filler captures that carry no memory at all — a verbal shrug. Like the
 * self-cancel list this is anchored to the WHOLE trimmed utterance so we never
 * drop a real note that merely starts with "ok". Conservative by design (the
 * keep-when-in-doubt bias): anything not on this short list is kept.
 */
const FILLER_PATTERNS: RegExp[] = [
  /^(ok|okay|kk)$/,
  /^(um+|uh+|hmm+|erm+)$/,
  /^(yeah|yep|nope|nah)$/,
  /^(test|testing)$/,
];

/**
 * Normalize an utterance for command matching: lowercase, collapse whitespace,
 * and strip surrounding/trailing punctuation and a trailing politeness word so
 * "Scratch that." / "scratch that!" / "scratch that, please" all match the bare
 * "scratch that" command form.
 */
function normalizeCommand(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[.,!?;:]+$/g, '') // drop trailing punctuation.
    .replace(/\b,?\s*please$/g, '') // drop a trailing "please".
    .replace(/[.,!?;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True iff the WHOLE utterance is a tight self-cancel command (e.g. "scratch that"). */
export function isSelfCancel(text: string): boolean {
  const normalized = normalizeCommand(text);
  return SELF_CANCEL_PATTERNS.some((re) => re.test(normalized));
}

/** True iff the WHOLE utterance is pure filler that carries no memory (e.g. "ok", "um"). */
export function isFiller(text: string): boolean {
  const normalized = normalizeCommand(text);
  return FILLER_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Cosine similarity of two equal-length vectors, in [-1, 1]. Returns 0 for a
 * missing/empty/mismatched-length vector (treated as "not similar" — the
 * keep-when-in-doubt bias: we never fold without two real, comparable vectors).
 * Pure: no I/O.
 */
export function cosineSimilarity(a: number[] | null, b: number[] | null): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}
