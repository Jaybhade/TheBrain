import type { Entity } from '@thebrain/types';

/**
 * Encoder scoring stage (#99): derive a real `salience` and `confidence` per
 * memory, replacing the hardcoded `0.6`/`0.7` capture-time stubs, plus a
 * `suggestedTtl` (ISO-8601 duration | null) consumed by the forgetting GC.
 *
 * Pure + in-process: every input is a feature of the capture itself (its text)
 * or the deterministic #98 extraction (`entities[]`/`tags[]`) already produced
 * this encode run — NO network/LLM call. That makes it hermetic and signal-
 * driven by construction: the same input always yields the same scores, and
 * different inputs yield measurably different ones. Because nothing leaves the
 * box, it needs NO privacy fence (#112) — contrast the summarize/extract/embed
 * stages, which do.
 *
 * salience [0..1]  — how important/worth-keeping this memory is. Derived from
 *   explicit emphasis (caps runs, exclamation, emphatic words), entity density
 *   (more grounded named things ⇒ more salient), emotional intensity, and a mild
 *   length signal. These feed §06 heat (#78) and §05 ranking (#80).
 * confidence [0..1] — how much we trust the extraction was clean. Derived from
 *   classifier/extraction AGREEMENT: a capture that yielded entities AND tags off
 *   coherent prose scores high; an ambiguous/sparse capture (no entities, few
 *   tags, very short or punctuation-heavy) scores low. Confidence must be REAL
 *   before any calibration eval is meaningful.
 */

/** Signals the scorer reads — the capture text plus the #98 extraction result. */
export interface ScoringInput {
  text: string;
  entities: Entity[];
  tags: string[];
}

/** What the scorer derives for the encoder to persist. */
export interface ScoringResult {
  /** Importance in [0, 1]. */
  salience: number;
  /** Trustworthiness in [0, 1]. */
  confidence: number;
  /**
   * Suggested time-to-live as an ISO-8601 duration (e.g. `P30D`), or `null` when
   * the memory is important enough that it should NOT auto-expire. The encoder
   * resolves this onto the absolute `ttlAt` column (capturedAt + duration); a
   * `null` leaves `ttlAt` unset (no forgetting).
   */
  suggestedTtl: string | null;
}

/** Emphatic words that signal the writer cared — a salience bump. */
const EMPHASIS_WORDS = new Set([
  'important',
  'urgent',
  'critical',
  'remember',
  'must',
  'never',
  'always',
  'crucial',
  'key',
  'vital',
  'essential',
  'asap',
  'deadline',
]);

/**
 * Emotional-intensity cues (either valence) — an emotional charge makes a memory
 * more salient (we keep what moved us). Kept small + lowercase; matched on the
 * stripped word tokens so punctuation doesn't hide them.
 */
const EMOTION_WORDS = new Set([
  'love',
  'loved',
  'hate',
  'hated',
  'amazing',
  'terrible',
  'awful',
  'wonderful',
  'excited',
  'scared',
  'afraid',
  'angry',
  'happy',
  'sad',
  'furious',
  'thrilled',
  'devastated',
  'heartbroken',
  'incredible',
  'fantastic',
]);

/** Clamp a number into [0, 1]. */
function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** Lowercased, punctuation-stripped word tokens (length-filtered by callers). */
function wordTokens(text: string): string[] {
  return text
    .split(/\s+/)
    .map((t) => t.replace(/[^A-Za-z0-9-]/g, '').toLowerCase())
    .filter(Boolean);
}

/**
 * Derive `salience`, `confidence` and a `suggestedTtl` from the capture text and
 * the #98 extraction result. Pure: no I/O, no clock read, no randomness — the
 * same input always maps to the same output (hermetic + deterministic, #99).
 */
export function scoreMemory(input: ScoringInput): ScoringResult {
  const text = input.text.trim();
  const tokens = wordTokens(text);
  const wordCount = tokens.length;

  // ---- salience signals (each contributes a bounded, additive bump) --------

  // Explicit emphasis: CAPS runs (>= 2 letters, e.g. "ASAP"), exclamation marks,
  // and emphatic words. A writer shouting/insisting cares more.
  const capsRuns = (text.match(/\b[A-Z]{2,}\b/g) ?? []).length;
  const exclamations = (text.match(/!/g) ?? []).length;
  const emphasisHits = tokens.filter((t) => EMPHASIS_WORDS.has(t)).length;
  const emphasis = clamp01(0.18 * capsRuns + 0.12 * exclamations + 0.18 * emphasisHits);

  // Entity density: grounded named things per word. A note packed with people/
  // places/times is more worth keeping than an empty musing. Normalized so a
  // couple of entities in a short note already reads as dense.
  const entityDensity = wordCount > 0 ? clamp01((input.entities.length / wordCount) * 3) : 0;

  // Emotional intensity: emotionally charged language is memorable.
  const emotionHits = tokens.filter((t) => EMOTION_WORDS.has(t)).length;
  const emotion = clamp01(0.25 * emotionHits);

  // Length: a substantive note carries more than a two-word fragment. Saturates
  // quickly (~40 words) so verbosity alone can't dominate the real signals.
  const length = clamp01(wordCount / 40);

  // Weighted blend over a small neutral base, clamped. Emphasis + entity density
  // are the strongest levers; length is the weakest. A trivial fragment ("ok")
  // lands near the base (~0.2); an emphatic, entity-rich note climbs toward 1.
  const salience = clamp01(
    0.2 + 0.3 * emphasis + 0.28 * entityDensity + 0.22 * emotion + 0.12 * length,
  );

  // ---- confidence: extraction/classifier agreement -------------------------
  // High when the extraction found BOTH entities and tags off coherent prose —
  // the encoder's signals agree the capture is clear. Low when the capture is
  // ambiguous: nothing extracted, almost no content words, or so short there's
  // nothing to be confident about.
  const hasEntities = input.entities.length > 0;
  const hasTags = input.tags.length > 0;
  // Tag coverage: fraction of (length-filtered) content words that surfaced as a
  // tag. Coherent prose surfaces several salient keywords; punctuation-heavy or
  // ambiguous text surfaces few.
  const contentWords = tokens.filter((t) => t.length >= 3).length;
  const tagCoverage = contentWords > 0 ? clamp01(input.tags.length / contentWords) : 0;

  // Agreement blend: entities and tags are the two extraction signals; their
  // presence + coverage drives trust. A very short capture is penalized — there
  // isn't enough to agree on.
  const lengthTrust = clamp01(wordCount / 6);
  const confidence = clamp01(
    0.2 +
      (hasEntities ? 0.25 : 0) +
      (hasTags ? 0.15 : 0) +
      0.25 * tagCoverage +
      0.15 * lengthTrust,
  );

  // ---- suggested TTL: how long before this is eligible for forgetting ------
  // High-salience memories should NOT auto-expire (keep what matters); trivial
  // ones get a short TTL. Bucketed off salience so it's deterministic and reads
  // as a coarse "keep-ness", not false precision.
  const suggestedTtl = suggestTtl(salience);

  return { salience, confidence, suggestedTtl };
}

/**
 * Map salience → an ISO-8601 TTL duration (or `null` to never auto-expire).
 * Coarse buckets: clearly-important memories are kept indefinitely; middling
 * ones get a long horizon; trivial fragments expire soon so the forgetting GC
 * (future) can reclaim them. Pure function of salience → deterministic.
 */
export function suggestTtl(salience: number): string | null {
  if (salience >= 0.6) return null; // important — keep it.
  if (salience >= 0.4) return 'P180D'; // middling — half a year.
  if (salience >= 0.3) return 'P30D'; // low — a month.
  return 'P7D'; // trivial — a week.
}

/**
 * Resolve a suggested ISO-8601 duration onto an absolute expiry timestamp from a
 * base time. Supports the day/week/month/year + H/M/S forms the scorer emits
 * (calendar months/years are approximated as 30/365 days — TTL is a coarse
 * forgetting horizon, not a calendar deadline). Returns `null` for a `null`
 * duration (never expire) or an unparseable one (fail safe: don't expire).
 */
export function resolveTtl(duration: string | null, base: Date): Date | null {
  if (!duration) return null;
  const match =
    /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      duration,
    );
  if (!match) return null;
  const [, y, mo, w, d, h, mi, s] = match;
  const DAY = 86_400_000;
  let ms = 0;
  ms += Number(y ?? 0) * 365 * DAY;
  ms += Number(mo ?? 0) * 30 * DAY;
  ms += Number(w ?? 0) * 7 * DAY;
  ms += Number(d ?? 0) * DAY;
  ms += Number(h ?? 0) * 3_600_000;
  ms += Number(mi ?? 0) * 60_000;
  ms += Number(s ?? 0) * 1_000;
  if (ms <= 0) return null;
  return new Date(base.getTime() + ms);
}
