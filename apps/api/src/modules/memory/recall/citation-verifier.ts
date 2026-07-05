/**
 * Citation verifier (§05.5, ADR-0007) — read-path node ⑤, the guard AFTER
 * grounded reconstruction (#143). It enforces the two halves of the §05.5
 * grounding contract on the reconstructed prose:
 *
 *   1. every `[m-id]` the answer cites resolves to a SUPPLIED candidate, and
 *   2. every factual span carries a citation.
 *
 * An uncited factual span, or a citation to an id that was never retrieved, is a
 * hallucination — we do not ship it. The remedy ladder is §05.5's: strip the
 * offending spans, regenerate ONCE, and if the answer still cannot stand on
 * cited evidence, DOWNGRADE it to an honest "not sure" (the confidence-miss
 * path) rather than emit an unsupported sentence.
 *
 * This hardens the ANN-era {@link selectCitations} (which only intersected a
 * self-reported id list) for the inline-`[m-id]` prose the reconstruction node
 * now produces. Pure {@link verifyCitations} does the post-check + strip;
 * {@link verifyAndFinalize} wires the regenerate-once-else-downgrade policy. No
 * network, no DB — unit-testable offline. Confidence banding is the next node (#145).
 */

/** Match an inline `[id]` citation token (no nested brackets). */
const CITATION_RE = /\[([^\][]+)\]/g;

/**
 * Split prose into sentence-sized chunks such that concatenating every chunk
 * reproduces the ORIGINAL string byte-for-byte (each chunk keeps its terminator
 * and trailing whitespace). This lets us drop a bad span and leave the rest
 * untouched, rather than re-rendering (and subtly changing) a clean answer.
 */
function chunk(answer: string): string[] {
  return answer.match(/[^.!?]*[.!?]+\s*|[^.!?]+$/g) ?? [];
}

/** Does this chunk carry a factual claim (real words), ignoring its citation tokens? */
function isFactual(text: string): boolean {
  return /[A-Za-z0-9]{2,}/.test(text.replace(CITATION_RE, ' '));
}

/** Citation ids in a chunk, in order (may include dangling/hallucinated ones). */
function citationsIn(text: string): string[] {
  return [...text.matchAll(CITATION_RE)].map((m) => m[1]!.trim());
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The verdict of a citation post-check, plus the repaired (stripped) answer. */
export interface CitationReport {
  /** True iff no dangling citation AND no uncited factual span were found. */
  ok: boolean;
  /** Cited ids that were NOT in the supplied set (hallucinated), deduped. */
  danglingIds: string[];
  /** Factual spans that carried NO citation at all (dropped), verbatim. */
  uncitedSpans: string[];
  /** Valid cited ids surviving in {@link strippedAnswer}, in order, deduped. */
  citedIds: string[];
  /** The answer with unsupported spans removed and dangling `[id]` tokens dropped. */
  strippedAnswer: string;
}

/**
 * Post-check `answer` against the `suppliedIds` (§05.5). Every factual span must
 * carry a citation to a supplied id; a span that does not is DROPPED:
 *  - a factual span with NO citation → recorded in `uncitedSpans` and removed;
 *  - a factual span whose citations are ALL dangling → its ids go to
 *    `danglingIds` and the span is removed;
 *  - a factual span with a MIX of valid + dangling citations → kept, but the
 *    dangling `[id]` tokens are stripped out (a hallucinated id never survives);
 *  - a non-factual chunk (whitespace/punctuation glue) → kept as-is.
 * `ok` is true only when nothing was dangling and nothing was uncited. The
 * result is PURE — no regenerate/downgrade decision here (that is
 * {@link verifyAndFinalize}).
 */
export function verifyCitations(answer: string, suppliedIds: string[]): CitationReport {
  const supplied = new Set(suppliedIds);
  const danglingIds: string[] = [];
  const uncitedSpans: string[] = [];
  const citedIds: string[] = [];
  const kept: string[] = [];

  for (const piece of chunk(answer)) {
    if (!isFactual(piece)) {
      kept.push(piece); // pure glue — keep it
      continue;
    }

    const ids = citationsIn(piece);
    const valid = ids.filter((id) => supplied.has(id));
    const dangling = ids.filter((id) => !supplied.has(id));

    if (valid.length === 0) {
      // Unsupported claim — drop the whole span. Classify why it failed.
      if (dangling.length > 0) danglingIds.push(...dangling);
      else uncitedSpans.push(piece.trim());
      continue;
    }

    // Keep the span, but excise any dangling `[id]` tokens (with a leading space).
    let cleaned = piece;
    for (const id of dangling) {
      danglingIds.push(id);
      cleaned = cleaned.replace(new RegExp(`\\s*\\[${escapeRegExp(id)}\\]`, 'g'), '');
    }
    kept.push(cleaned);
    citedIds.push(...valid);
  }

  const strippedAnswer = kept.join('').replace(/ {2,}/g, ' ').trim();
  return {
    ok: danglingIds.length === 0 && uncitedSpans.length === 0,
    danglingIds: dedupe(danglingIds),
    uncitedSpans,
    citedIds: dedupe(citedIds),
    strippedAnswer,
  };
}

function dedupe(ids: string[]): string[] {
  return [...new Set(ids)];
}

/** Input to {@link verifyAndFinalize}: the reconstruct output + a one-shot regenerate. */
export interface FinalizeInput {
  query: string;
  /** The reconstructed answer prose (inline `[id]` citations). */
  answer: string;
  /** The reconstruct node's self-reported cited ids — accepted, but re-derived from the text here. */
  citedIds?: string[];
  /** The candidate ids that were actually supplied to reconstruction. */
  suppliedIds: string[];
  /**
   * Regenerate the answer ONCE on a violation (§05.5). Typically re-invokes the
   * reconstruction node. Omitted ⇒ no retry (straight to strip/downgrade).
   */
  regenerate?: () => Promise<{ answer: string; citedIds: string[] }>;
}

/** The finalized answer after verification, with what happened along the way. */
export interface FinalizeResult {
  answer: string;
  citedIds: string[];
  /** True iff ≥1 supplied id is cited (an ungrounded answer is a miss). */
  grounded: boolean;
  /** True iff we dropped to the honest "not sure" miss path. */
  downgraded: boolean;
  /** True iff we regenerated once before finalizing. */
  regenerated: boolean;
}

/** The honest empty-state an unsupportable answer downgrades to (§05.5 / §05.10). */
function notSure(query: string): FinalizeResult {
  return {
    answer: `I'm not sure — I don't have a memory that answers "${query}".`,
    citedIds: [],
    grounded: false,
    downgraded: true,
    regenerated: false,
  };
}

/**
 * Verify a reconstructed answer and apply the §05.5 remedy ladder:
 *  1. verify; if clean, ship it (stripped == original);
 *  2. on a violation, REGENERATE once (if a `regenerate` is provided) and verify
 *     the retry instead;
 *  3. if still not clean, keep the STRIPPED answer when ≥1 cited span survives;
 *  4. otherwise DOWNGRADE to an honest "not sure" — never ship an unsupported
 *     sentence.
 * `citedIds` are always re-derived from the surviving text, so a provider's
 * self-report can neither add a citation the prose lacks nor rescue a dangling one.
 */
export async function verifyAndFinalize(input: FinalizeInput): Promise<FinalizeResult> {
  let report = verifyCitations(input.answer, input.suppliedIds);
  let regenerated = false;

  if (!report.ok && input.regenerate) {
    const retry = await input.regenerate();
    regenerated = true;
    report = verifyCitations(retry.answer, input.suppliedIds);
  }

  if (report.ok) {
    return {
      answer: report.strippedAnswer,
      citedIds: report.citedIds,
      grounded: report.citedIds.length > 0,
      downgraded: false,
      regenerated,
    };
  }

  // Still not clean after the (optional) retry: keep the stripped remainder if it
  // still stands on cited evidence, else downgrade to an honest miss.
  if (report.citedIds.length > 0 && report.strippedAnswer.length > 0) {
    return {
      answer: report.strippedAnswer,
      citedIds: report.citedIds,
      grounded: true,
      downgraded: false,
      regenerated,
    };
  }

  return { ...notSure(input.query), regenerated };
}
