import type {
  ConversationTurn,
  Entity,
  EntityRole,
  MemoryType,
  MemoryTypeAttrs,
} from '@thebrain/types';
import type {
  BeliefStance,
  LlmProvider,
  ReconstructEvidence,
  ReconstructMode,
  ReconstructResult,
  TypeClassification,
} from './provider.js';
import { parseSegmentResponse, parseTypeAttrsResponse } from './provider.js';

/** Positive / negative sentiment markers for the deterministic fake stance rule. */
const POSITIVE_WORDS = new Set([
  'love',
  'loves',
  'like',
  'likes',
  'enjoy',
  'enjoys',
  'prefer',
  'prefers',
  'great',
  'good',
  'happy',
  'glad',
  'best',
]);
const NEGATIVE_WORDS = new Set([
  'dread',
  'dreads',
  'hate',
  'hates',
  'dislike',
  'dislikes',
  'avoid',
  'avoids',
  'bad',
  'awful',
  'anxious',
  'fear',
  'fears',
  'worst',
]);

/** Lowercased temporal words that always classify as role 'time'. */
const TIME_WORDS = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'today',
  'tomorrow',
  'yesterday',
  'tonight',
  'morning',
  'afternoon',
  'evening',
  'noon',
  'midnight',
]);

/**
 * Prepositions that, when they immediately precede a capitalized proper noun,
 * signal a PLACE ("at Blue Bottle", "in Berlin", "near the office"). A bare
 * capitalized name with no place-preposition in front defaults to a person.
 */
const PLACE_PREPS = new Set(['at', 'in', 'near', 'by', 'to', 'from', 'on']);

/** Common sentence-initial verbs/words we never treat as a proper-noun entity. */
const STOP_CAPS = new Set([
  'met',
  'saw',
  'had',
  'the',
  'a',
  'an',
  'i',
  'we',
  'they',
  'he',
  'she',
  'it',
  'my',
  'our',
  'called',
  'went',
  'talked',
]);

/** Lowercased tokens never worth surfacing as a tag. */
const TAG_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'with',
  'at',
  'in',
  'on',
  'of',
  'to',
  'for',
  'from',
  'by',
  'near',
  'met',
  'saw',
  'had',
  'this',
  'that',
  'we',
  'i',
  'she',
  'he',
  'it',
  'they',
  'my',
  'our',
  'is',
  'was',
  'were',
  'are',
  'be',
]);

/* ── Deterministic type-classifier signals (#96) ─────────────────────────────
 * NOT a real classifier — a small, STABLE rule set good enough to exercise the
 * five-type branches hermetically (AC1) and stay reproducible across runs. Real
 * classification quality is the Claude/OpenAI provider's job. The rules are
 * checked in PRECEDENCE order (prospective → procedural → emotional → semantic →
 * episodic default) so a note matching several signals gets the most specific. */

/** First-person affect markers ⇒ `emotional` ("felt anxious", "I'm scared"). */
const EMOTION_WORDS = new Set([
  'felt',
  'feel',
  'feeling',
  'anxious',
  'anxiety',
  'nervous',
  'scared',
  'afraid',
  'angry',
  'sad',
  'happy',
  'excited',
  'proud',
  'ashamed',
  'guilty',
  'lonely',
  'overwhelmed',
  'stressed',
  'relieved',
  'frustrated',
]);

/** Intention markers that, combined with a future-time word, ⇒ `prospective`. */
const INTENT_WORDS = new Set([
  'will',
  'gonna',
  'need',
  'must',
  'should',
  'remember',
  'remind',
  'plan',
  'schedule',
  'todo',
  "don't",
  'dont',
]);

/** Future-time markers (weekday/relative) that push an intention to `prospective`. */
const FUTURE_TIME_WORDS = new Set([
  'tomorrow',
  'tonight',
  'later',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'next',
  'soon',
  'upcoming',
]);

/**
 * Procedural markers ⇒ `procedural`: a how-to / runbook / step sequence. Kept
 * tight so a normal event ("first I met her") does not read as a procedure.
 */
const PROCEDURAL_WORDS = new Set([
  'runbook',
  'how-to',
  'howto',
  'recipe',
  'steps',
  'procedure',
  'process',
  'instructions',
  'checklist',
  'workflow',
]);

/**
 * Present-tense stative / relational verbs that mark a durable FACT/belief ⇒
 * `semantic` ("Priya IS allergic", "the office HAS parking", "she LIVES in Berlin").
 * `is/are/was` are handled separately so a past-tense narration stays episodic.
 */
const SEMANTIC_VERBS = new Set([
  'is',
  'are',
  'am',
  'has',
  'have',
  'likes',
  'loves',
  'hates',
  'prefers',
  'lives',
  'works',
  'knows',
  'owns',
  'means',
]);

/**
 * Past-tense episodic verbs — a narrated event ⇒ `episodic` ("met Priya",
 * "went to the cafe", "saw the demo"). Precedence puts this last (the default),
 * but the explicit list lets the confidence signal reflect a real match.
 */
const EPISODIC_VERBS = new Set([
  'met',
  'saw',
  'went',
  'had',
  'called',
  'talked',
  'visited',
  'attended',
  'ate',
  'drank',
  'played',
  'watched',
  'finished',
]);

/** Lowercase a token, stripping surrounding punctuation but keeping apostrophes. */
function normToken(raw: string): string {
  return raw.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, '');
}

/** Normalize a surface form to a stable graph-node slug (lowercase, spaces→'-'). */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * A deterministic, network-free Recall answerer. It composes a short grounded
 * answer from the supplied contexts and reports their ids as `usedIds` — so the
 * citation invariant (§ 13.5) holds offline too: every cited id is a real
 * retrieved memory. NOT a real LLM — answer quality is the Claude provider's
 * job. Used whenever no API key is set (or LLM_PROVIDER=fake).
 */
export class FakeLlmProvider implements LlmProvider {
  /** In-process, network-free — safe for private memories (#112). */
  readonly isThirdParty = false;

  async answer(
    query: string,
    contexts: { id: string; text: string }[],
    // History (#55) is accepted for signature compatibility but deliberately
    // ignored: the fake stays deterministic so history-agnostic tests are stable.
    _history?: ConversationTurn[],
  ): Promise<{ answer: string; usedIds: string[] }> {
    if (contexts.length === 0) {
      return {
        answer: `I don't have a memory about "${query}".`,
        usedIds: [],
      };
    }
    // Ground the answer in the retrieved text, top context first.
    const snippets = contexts.map((c) => c.text.trim()).filter(Boolean);
    const lead = contexts.length === 1 ? 'Based on 1 memory' : `Based on ${contexts.length} memories`;
    return {
      answer: `${lead}: ${snippets.join(' ')}`,
      usedIds: contexts.map((c) => c.id),
    };
  }

  /**
   * Deterministic, network-free grounded reconstruction (§05.5, #143). NOT a real
   * LLM — it composes a grounded answer straight from the evidence summaries,
   * attaching each summary's `[id]` inline so the citation invariant holds offline
   * (every factual span carries a real, retrieved id — nothing invented):
   *  - `single_answer`: answer from the TOP evidence item, one cited claim.
   *  - `cluster_summary`: roll up EVERY evidence item, each span cited in order.
   * `citedIds` are exactly the ids it cited (a subset of the provided evidence).
   * History (#55) is accepted for signature parity but ignored (determinism).
   * Real reconstruction quality is the Claude/OpenAI provider's job. Callers skip
   * this on an empty corpus, so `evidence` is expected non-empty; an empty list
   * defensively yields an empty, uncited answer rather than throwing.
   */
  async reconstruct(
    _query: string,
    evidence: ReconstructEvidence[],
    mode: ReconstructMode,
    _history?: ConversationTurn[],
  ): Promise<ReconstructResult> {
    if (evidence.length === 0) return { answer: '', citedIds: [] };

    const cite = (e: ReconstructEvidence) => `${e.summary.trim()} [${e.id}]`;

    if (mode === 'cluster_summary') {
      // Roll up across every clustered memory, each span attributed.
      return {
        answer: `Across ${evidence.length} memories: ${evidence.map(cite).join('; ')}.`,
        citedIds: evidence.map((e) => e.id),
      };
    }

    // single_answer: the pinpoint answer rests on the top evidence item.
    const top = evidence[0]!;
    return { answer: `${cite(top)}.`, citedIds: [top.id] };
  }

  /**
   * Deterministic, network-free summary (#97). NOT a real LLM — it returns the
   * FIRST SENTENCE of the input. This is:
   *  - shorter than any multi-sentence source (AC1 holds), and
   *  - stable for the same input (so re-encoding hits the content-hash cache, AC2).
   * A single-sentence input is returned unchanged (it IS its own first sentence)
   * so the fake hash-embedder still treats `summary ≈ text` for short captures —
   * keeping the offline recall tests' identical-text ANN match intact. Real
   * summary quality is the Claude/OpenAI provider's job.
   */
  async summarize(text: string): Promise<string> {
    const trimmed = text.trim();
    // First sentence: up to (and including) the first sentence terminator that
    // is followed by whitespace or end-of-string. No terminator → whole input.
    const match = /^.*?[.!?](?=\s|$)/s.exec(trimmed);
    return (match ? match[0] : trimmed).trim();
  }

  /**
   * Deterministic, network-free stance classification (#201, §08.7). NOT a real
   * stance model — a small sentiment + overlap rule good enough to exercise the
   * belief-migration branches hermetically and stay STABLE across runs:
   *  - opposite sentiment polarity (one positive, one negative) → `contradict`
   *    ("I love the gym" vs "I dread the gym");
   *  - same polarity AND the incoming adds words beyond the existing (a strict
   *    content superset) → `refine`;
   *  - otherwise → `agree`.
   * Real stance quality is the Claude/OpenAI provider's job.
   */
  async classifyStance(existing: string, incoming: string): Promise<BeliefStance> {
    const polarity = (text: string): number => {
      let score = 0;
      for (const raw of text.toLowerCase().split(/\s+/)) {
        const w = raw.replace(/[^a-z]/g, '');
        if (POSITIVE_WORDS.has(w)) score += 1;
        if (NEGATIVE_WORDS.has(w)) score -= 1;
      }
      return score;
    };
    const pe = polarity(existing);
    const pi = polarity(incoming);
    if ((pe > 0 && pi < 0) || (pe < 0 && pi > 0)) return 'contradict';

    const words = (text: string): Set<string> =>
      new Set(text.toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z0-9]/g, '')).filter(Boolean));
    const existingWords = words(existing);
    const incomingWords = words(incoming);
    const incomingIsSuperset =
      incomingWords.size > existingWords.size && [...existingWords].every((w) => incomingWords.has(w));
    if (incomingIsSuperset) return 'refine';

    return 'agree';
  }

  /**
   * Deterministic, network-free type classification (#96, §11.7). NOT a real
   * classifier — a small precedence rule set good enough to exercise all five
   * type branches hermetically (AC1) and stay STABLE across re-encodes. Scores
   * each type from token signals, then picks the highest; ties and a signal-less
   * note fall through to `episodic` (the safe neutral default capture used to
   * hardcode). The per-type confidence map is the normalized signal strength.
   * Precedence (by design):
   *  - `prospective` — an intention word AND a future-time word ("need to call
   *     the dentist tomorrow"). The DETERMINISTIC future-time rule in the encoder
   *     (`maybeArmReminder`) is the authoritative override; this only mirrors it.
   *  - `procedural`  — a how-to / runbook / steps marker ("the deploy runbook").
   *  - `emotional`   — a first-person affect marker ("felt anxious before the demo").
   *  - `semantic`    — a present-tense stative/relational fact ("Priya is allergic
   *     to peanuts"), UNLESS the sentence narrates a past event.
   *  - `episodic`    — a narrated past event ("met Priya at the cafe"), and the
   *     default when nothing else fits.
   * Real classification quality is the Claude/OpenAI provider's job.
   */
  async classifyType(text: string): Promise<TypeClassification> {
    const confidence: Record<MemoryType, number> = {
      episodic: 0,
      semantic: 0,
      prospective: 0,
      emotional: 0,
      procedural: 0,
    };

    const tokens = text.split(/\s+/).map(normToken).filter(Boolean);

    const hasIntent = tokens.some((t) => INTENT_WORDS.has(t));
    const hasFutureTime = tokens.some((t) => FUTURE_TIME_WORDS.has(t));
    const hasEmotion = tokens.some((t) => EMOTION_WORDS.has(t));
    const hasProcedural = tokens.some((t) => PROCEDURAL_WORDS.has(t));
    const hasEpisodicVerb = tokens.some((t) => EPISODIC_VERBS.has(t));
    const hasSemanticVerb = tokens.some((t) => SEMANTIC_VERBS.has(t));

    // Score every type so the confidence map reflects what fired, then pick by
    // precedence. Higher constants = higher precedence on a tie.
    if (hasIntent && hasFutureTime) confidence.prospective = 0.9;
    else if (hasFutureTime) confidence.prospective = 0.4;

    if (hasProcedural) confidence.procedural = 0.85;

    // Emotional only when NOT primarily narrating a past event ("felt anxious"
    // is emotional; "met Priya, had a great time" stays episodic).
    if (hasEmotion) confidence.emotional = hasEpisodicVerb ? 0.5 : 0.8;

    // Semantic (durable fact) when a stative verb is present and the note does
    // not narrate a past event — "Priya is allergic" vs "met Priya".
    if (hasSemanticVerb && !hasEpisodicVerb) confidence.semantic = 0.75;

    // Episodic: a past-tense event verb, or the neutral default (never 0 so a
    // fully signal-less note still resolves to episodic).
    confidence.episodic = hasEpisodicVerb ? 0.7 : 0.3;

    // Pick the highest-scoring type; on an exact tie, precedence order wins.
    const order: MemoryType[] = ['prospective', 'procedural', 'emotional', 'semantic', 'episodic'];
    let best: MemoryType = 'episodic';
    let bestScore = -1;
    for (const t of order) {
      if (confidence[t] > bestScore) {
        best = t;
        bestScore = confidence[t];
      }
    }

    return { type: best, confidence };
  }

  /**
   * Deterministic, network-free per-type attribute extraction (#100, §11.7). NOT
   * a real extractor — a small, STABLE rule set per type, good enough to exercise
   * every branch hermetically (AC1/AC2) and stay reproducible across re-encodes.
   * Each branch returns ONLY fields it can ground in the text; a signal-less note
   * yields `{}` (always schema-valid — defaults fill over time). The result is run
   * through {@link parseTypeAttrsResponse} exactly as a real reply would be, so
   * the fake and real paths share the same schema guard. `prospective` is not a
   * valid argument (its attrs are the reminder-arm override's), so the type
   * excludes it. Real extraction quality is the Claude/OpenAI provider's job.
   */
  async extractTypeAttrs(
    type: Exclude<MemoryType, 'prospective'>,
    text: string,
  ): Promise<MemoryTypeAttrs> {
    const trimmed = text.trim();
    if (!trimmed) return {};

    // Reuse the #98 entity heuristic so people/places/times are consistent with
    // what the extraction stage would surface for the same note.
    const { entities } = await this.extract(trimmed);

    let payload: Record<string, unknown> = {};
    switch (type) {
      case 'episodic': {
        const participants = entities.filter((e) => e.role === 'person').map((e) => e.text);
        const location = entities.find((e) => e.role === 'place')?.text;
        payload = {
          participants,
          ...(location ? { location } : {}),
          // eventTime is deliberately omitted: the fake does not parse a concrete
          // ISO datetime here (that is the reminder-arm rule's job for prospective).
        };
        break;
      }
      case 'semantic': {
        // Split on the FIRST stative/relational verb: everything before is the
        // subject, the verb + everything after is the predicate ("Priya is
        // allergic to peanuts" → subject "Priya", predicate "is allergic to peanuts").
        const tokens = trimmed.split(/\s+/);
        const pivot = tokens.findIndex((t) => SEMANTIC_VERBS.has(normToken(t)));
        if (pivot > 0) {
          payload = {
            subject: tokens.slice(0, pivot).join(' '),
            predicate: tokens.slice(pivot).join(' '),
          };
        }
        break;
      }
      case 'emotional': {
        // Valence from sentiment polarity (clamped to [-1,1]); arousal from the
        // number of affect markers present (clamped to [0,1]). Deterministic.
        let polarity = 0;
        let affect = 0;
        for (const raw of trimmed.toLowerCase().split(/\s+/)) {
          const w = raw.replace(/[^a-z']/g, '');
          if (POSITIVE_WORDS.has(w)) polarity += 1;
          if (NEGATIVE_WORDS.has(w)) polarity -= 1;
          if (EMOTION_WORDS.has(w)) affect += 1;
        }
        const valence = Math.max(-1, Math.min(1, polarity));
        // At least one affect marker fired (the note was classified emotional),
        // so arousal is a positive, bounded function of how many markers appear.
        const arousal = Math.max(0, Math.min(1, 0.4 + 0.2 * affect));
        payload = { valence, arousal };
        break;
      }
      case 'procedural': {
        // Steps: split on a trailing "…:" lead-in, then on separators
        // (commas / semicolons / " then " / numbered "1." markers). Order preserved.
        const afterColon = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed;
        const steps = afterColon
          .split(/[;,]|\bthen\b|\d+\.\s*/i)
          .map((s) => s.trim())
          .filter(Boolean);
        payload = { steps };
        break;
      }
    }

    // Round-trip through the shared schema guard so the fake and real paths are
    // validated identically — an out-of-range value could never reach the caller.
    return parseTypeAttrsResponse(type, JSON.stringify(payload));
  }

  /**
   * Deterministic, network-free multi-object split (#102, §04.5). NOT a real
   * segmenter — a small, STABLE rule set good enough to exercise the fan-out
   * hermetically (AC1) and stay reproducible across re-encodes (AC2 rests on the
   * SAME input → the SAME ordered pieces → the same `uuid5` child ids):
   *  - first split on strong terminators (sentence enders `.?!`, semicolons,
   *    newlines) into clauses;
   *  - then split each clause on a coordinating " and " / " & " that JOINS TWO
   *    INDEPENDENT MEMORIES — detected by both sides carrying a memory-ish verb
   *    (an intention/episodic/semantic marker), so "call the dentist Friday and
   *    Priya is allergic to peanuts" splits (AC1) while "bread and butter" or
   *    "Sarah and I met" does not;
   *  - trim, drop empties/dupes, and — via {@link parseSegmentResponse} — fall
   *    back to a single object when nothing split (the N=1 single-object case).
   * The result is round-tripped through the shared parser so the fake and real
   * paths share the "always ≥1 object" guard. Real split quality is the
   * Claude/OpenAI provider's job.
   */
  async segment(text: string): Promise<string[]> {
    const trimmed = text.trim();
    if (!trimmed) return [];

    // A clause "looks like its own memory" when it carries a signal any of the
    // type branches would key on — a memory verb, an intention/affect marker, a
    // time word, or a named entity. We only break a coordination when BOTH sides
    // independently read as memories, so "call the dentist Friday and Priya is
    // allergic to peanuts" splits (an imperative-with-time clause + a fact clause)
    // while "bread and butter" (neither side a memory) stays one object.
    const looksLikeMemory = (clause: string): boolean => {
      const toks = clause.split(/\s+/).map(normToken).filter(Boolean);
      const hasVerbOrMarker = toks.some(
        (t) =>
          INTENT_WORDS.has(t) ||
          EPISODIC_VERBS.has(t) ||
          SEMANTIC_VERBS.has(t) ||
          EMOTION_WORDS.has(t) ||
          PROCEDURAL_WORDS.has(t) ||
          FUTURE_TIME_WORDS.has(t) ||
          TIME_WORDS.has(t),
      );
      // A capitalized proper noun (a person/place) also anchors a distinct memory
      // ("Priya is allergic…") — reuse the same first-token-safe cap heuristic the
      // entity extractor uses (skip a sentence-initial verb like "Call").
      const rawToks = clause.split(/\s+/);
      const hasEntity = rawToks.some((raw, i) => {
        const bare = raw.replace(/[^A-Za-z0-9-]/g, '');
        if (!bare || i === 0) return false; // skip the leading (often imperative) word
        return /^[A-Z][a-z]/.test(bare) && !STOP_CAPS.has(bare.toLowerCase());
      });
      return hasVerbOrMarker || hasEntity;
    };

    // 1) Strong terminators: sentence enders, semicolons, newlines.
    const clauses = trimmed
      .split(/(?<=[.!?])\s+|\s*;\s*|\n+/)
      .map((c) => c.trim())
      .filter(Boolean);

    // 2) Within each clause, break a coordinating "and"/"&" only when it joins two
    //    independent memories. Keep the join otherwise.
    const pieces: string[] = [];
    for (const clause of clauses) {
      const parts = clause.split(/\s+(?:and|&)\s+/i);
      if (parts.length >= 2) {
        const allIndependent = parts.every((p) => looksLikeMemory(p));
        if (allIndependent) {
          for (const p of parts) {
            const piece = p.trim();
            if (piece) pieces.push(piece);
          }
          continue;
        }
      }
      pieces.push(clause);
    }

    // Round-trip through the shared guard: dedupe/trim + the "always ≥1" fallback.
    return parseSegmentResponse(JSON.stringify({ objects: pieces }), trimmed);
  }

  /**
   * Deterministic, network-free entity + tag extraction (#98). NOT a real NER —
   * a small rule set good enough to satisfy AC1 hermetically and stay STABLE
   * across re-encodes:
   *  - temporal words (weekdays, "today/tomorrow", times of day) → role 'time';
   *  - a capitalized proper noun immediately after a place-preposition
   *    ("at Blue Bottle") → role 'place'; a bare capitalized proper noun
   *    → role 'person';
   *  - capitalized runs are greedily merged so "Blue Bottle" is one entity.
   * `key` is a normalized slug of the surface form; `resolved` is always false
   * (no canonical entity store exists yet — full resolution is #79/graph work).
   * `tags` are the deterministic set of lowercased salient keywords (stopwords
   * and pure entity tokens removed), in first-seen order. Real extraction
   * quality is the Claude/OpenAI provider's job.
   */
  async extract(text: string): Promise<{ entities: Entity[]; tags: string[] }> {
    const trimmed = text.trim();
    if (!trimmed) return { entities: [], tags: [] };

    // Tokenize on whitespace, keeping a stripped (punctuation-free) view.
    const rawTokens = trimmed.split(/\s+/);
    const entities: Entity[] = [];
    const seenKeys = new Set<string>();

    const pushEntity = (surface: string, role: EntityRole) => {
      const key = slug(surface);
      if (!key || seenKeys.has(key)) return;
      seenKeys.add(key);
      entities.push({ key, text: surface, role, resolved: false });
    };

    for (let i = 0; i < rawTokens.length; i++) {
      const bare = rawTokens[i]!.replace(/[^A-Za-z0-9-]/g, '');
      if (!bare) continue;
      const lower = bare.toLowerCase();

      // Temporal words are role 'time' regardless of capitalization.
      if (TIME_WORDS.has(lower)) {
        pushEntity(bare, 'time');
        continue;
      }

      // Capitalized proper noun (not a known sentence-initial stop word). Greedily
      // merge a run of capitalized tokens into one surface form ("Blue Bottle").
      const isCap = /^[A-Z][a-z]/.test(bare);
      if (isCap && !STOP_CAPS.has(lower)) {
        const parts = [bare];
        let j = i + 1;
        while (j < rawTokens.length) {
          const nextBare = rawTokens[j]!.replace(/[^A-Za-z0-9-]/g, '');
          if (nextBare && /^[A-Z][a-z]/.test(nextBare) && !TIME_WORDS.has(nextBare.toLowerCase())) {
            parts.push(nextBare);
            j++;
          } else break;
        }
        const surface = parts.join(' ');

        // Place vs person: a place-preposition immediately before the run ⇒ place.
        const prevBare = i > 0 ? rawTokens[i - 1]!.replace(/[^A-Za-z0-9-]/g, '').toLowerCase() : '';
        const role: EntityRole = PLACE_PREPS.has(prevBare) ? 'place' : 'person';
        pushEntity(surface, role);
        i = j - 1; // skip the merged tokens
      }
    }

    // Tags: deterministic salient keywords — lowercased word tokens (>= 3 chars)
    // that are not stopwords, in first-seen order. Entity surface words ARE kept
    // (they are the most salient terms), so a sentence whose only content words
    // are entities still yields tags.
    const tags: string[] = [];
    const seenTags = new Set<string>();
    for (const raw of rawTokens) {
      const word = raw.replace(/[^A-Za-z0-9-]/g, '').toLowerCase();
      if (!word || word.length < 3) continue;
      if (TAG_STOPWORDS.has(word)) continue;
      if (seenTags.has(word)) continue;
      seenTags.add(word);
      tags.push(word);
    }

    return { entities, tags };
  }
}
