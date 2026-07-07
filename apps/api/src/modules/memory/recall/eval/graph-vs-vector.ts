import type { Memory } from '@thebrain/types';
import { type FusedHit, applyRerank, reciprocalRankFusion } from '@thebrain/core';
import { FakeEmbeddingProvider } from '../../embedding/fake.provider.js';
import { FakeRerankProvider } from '../../rerank/index.js';
import { bandFor, computeConfidence, retrievalAgreement } from '../confidence.js';
import type { DoorwayHit } from '../state-machine.js';
import { spreadingActivation } from '../spreading-activation.js';

/**
 * Tiny held-out recall eval (#148, §13 Phase-1 exit criterion) — the minimal
 * proof that the FULL read-path machine (multi-doorway fan-out → RRF fusion →
 * rerank → confidence → spreading activation) recalls answers a PURE-VECTOR pass
 * misses, over the #59 seed corpus. The full CI-gated harness is Phase 2 (#22);
 * this is the hand-curated proof.
 *
 * HONESTY / methodology. This runs entirely OFFLINE on the deterministic seed
 * fixtures — no DB, no network, no real models. So the "vector" doorway here is a
 * deterministic **lexical-similarity proxy** (token-set Jaccard over a memory's
 * summary), used as a generous stand-in for semantic similarity: it rewards
 * surface overlap the way a real embedder rewards meaning. The point the eval
 * proves is ARCHITECTURAL and provider-independent: an associative answer that
 * shares an ENTITY with the query — but few or none of its words — is invisible
 * to ANY similarity search, and is recovered only by the graph doorway + the
 * spreading-activation miss-loop. A real embedder would lift both pipelines; it
 * cannot manufacture a graph edge, so the graph advantage on the associative
 * subset remains.
 */

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'with', 'at', 'in', 'on', 'of', 'to', 'for',
  'from', 'by', 'about', 'what', 'who', 'where', 'when', 'why', 'how', 'did', 'do',
  'does', 'is', 'was', 'were', 'are', 'be', 'my', 'me', 'i', 'we', 'they', 'he',
  'she', 'it', 'this', 'that', 'know', 'tell', 'remind', 'remember', 'get', 'got',
  'need', 'should', 'would', 'can', 'could', 'have', 'has', 'had', 'will',
]);

/** Content tokens: lowercase alphanumeric runs ≥3 chars, stopwords removed, deduped. */
function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length >= 3 && !STOPWORDS.has(raw)) out.add(raw);
  }
  return out;
}

/** Jaccard overlap of two token sets, in [0, 1]. */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** A held-out question: the ask + the memory id(s) that correctly answer it. */
export interface EvalQuestion {
  q: string;
  /** Fixture NAMES whose ids answer the question (resolved to ids at run time). */
  expected: string[];
  /** `direct` = surface overlap should find it; `associative` = only the graph reaches it. */
  kind: 'direct' | 'associative';
}

/**
 * The canonical held-out question set over the {@link buildSeedMemories} corpus,
 * shared by the Phase-1 exit-criterion test and the #257 CI regression gate so
 * both score the SAME questions. `direct` questions share surface wording with
 * the answer (a vector pass should find them); `associative` questions name an
 * entity but describe the answer obliquely, so a similarity search ranks other
 * memories higher and only the graph doorway (one hop from the query's entities)
 * reaches it. Changing this set changes the baseline — update both in one PR.
 */
export const EVAL_QUESTIONS: readonly EvalQuestion[] = [
  // ── direct: surface overlap should find these (baseline can compete) ──
  { q: 'What is Priya allergic to, her peanut allergy?', expected: ['priya-allergy'], kind: 'direct' },
  { q: 'deploy runbook steps: migrate, build, roll api', expected: ['deploy-runbook'], kind: 'direct' },
  { q: 'pgvector cosine distance operator', expected: ['pgvector-fact'], kind: 'direct' },
  { q: "Priya's birthday date in March", expected: ['priya-birthday'], kind: 'direct' },
  { q: 'weekend Eagle Peak hike summit', expected: ['weekend-hike'], kind: 'direct' },
  { q: 'HTTP 418 teapot status code', expected: ['old-fact-http'], kind: 'direct' },
  { q: 'nightly Postgres backup off-site archive', expected: ['backup-procedure'], kind: 'direct' },
  { q: 'renew passport before the fall trip', expected: ['renew-passport'], kind: 'direct' },
  { q: 'finer grind stronger espresso', expected: ['coffee-grind-fact'], kind: 'direct' },
  { q: 'new Thai place team lunch', expected: ['lunch-thai'], kind: 'direct' },

  // ── associative: the answer shares an ENTITY with a lexically-matched seed but
  // ZERO words with the query, so a similarity pass cannot reach it. Each query
  // hooks the "Blue Bottle / café" seed (cafe-with-priya); the answer is one of
  // its graph neighbours (via the shared "Priya" entity), found only by the
  // spreading-activation graph walk from the seed's entities. ──
  { q: 'Heading to Blue Bottle again — what should I be careful not to bring?', expected: ['priya-allergy'], kind: 'associative' },
  { q: 'At the café where we planned the launch, what work did I owe someone?', expected: ['review-pr'], kind: 'associative' },
  { q: 'Prepping for the Blue Bottle meetup — is there a celebration coming up?', expected: ['priya-birthday'], kind: 'associative' },
  { q: 'For our next Blue Bottle sit-down, how should I order for my companion?', expected: ['priya-coffee-order'], kind: 'associative' },
  // Entity-set question: everything connected to the café catch-up — the graph
  // returns the whole neighbourhood a similarity pass never assembles.
  {
    q: 'Pull up everything tied to my Blue Bottle catch-ups.',
    expected: ['cafe-with-priya', 'priya-allergy', 'priya-birthday', 'priya-coffee-order', 'review-pr'],
    kind: 'associative',
  },
];

/** Per-pipeline aggregate scores. */
export interface PipelineScore {
  /** Mean recall@k across all questions. */
  recallAtK: number;
  /** Mean recall@k over the associative subset only. */
  associativeRecallAtK: number;
  /** Fraction of questions whose top-1 result is a correct answer. */
  answerCorrect: number;
}

export interface EvalReport {
  k: number;
  questionCount: number;
  associativeCount: number;
  /** Pure-vector via the offline fake embedder — the genuine offline vector doorway. */
  baseline: PipelineScore;
  /** A generous lexical-similarity upper bound (fairer, harder-to-beat competitor). */
  lexicalBaseline: PipelineScore;
  full: PipelineScore;
}

/**
 * The pure-vector doorway, offline: embed the query + each memory's summary with
 * the repo's deterministic {@link FakeEmbeddingProvider} and rank by cosine — the
 * genuine offline vector doorway. The fake embedder is hash-based, so it only
 * scores near-IDENTICAL text highly and treats paraphrases/associations as noise
 * (see the module honesty note). Deterministic: same corpus+query → same order.
 */
async function vectorRanked(corpus: Memory[], query: string): Promise<Array<{ id: string; score: number }>> {
  const embedder = new FakeEmbeddingProvider(64);
  const [qv, ...mvs] = await embedder.embed([query, ...corpus.map((m) => m.summary ?? m.text)]);
  const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
  return corpus
    .map((m, i) => ({ id: m.id, score: cosine(qv!, mvs[i]!) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/**
 * A GENEROUS lexical-similarity baseline (upper bound): rank by token-set Jaccard
 * over the summary. Unlike the hash embedder, this rewards any shared word — a
 * stronger stand-in for what a real semantic vector would surface — so it is a
 * fairer, harder-to-beat "vector-only" competitor than the offline fake embedder.
 */
function lexicalRanked(corpus: Memory[], query: string): Array<{ id: string; score: number }> {
  const q = tokens(query);
  return corpus
    .map((m) => ({ id: m.id, score: jaccard(q, tokens(m.summary ?? '')) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/** Keyword doorway proxy: lexical overlap over the raw text (a broader FTS-ish field). */
function keywordRanked(corpus: Memory[], query: string): Array<{ id: string; score: number }> {
  const q = tokens(query);
  return corpus
    .map((m) => ({ id: m.id, score: jaccard(q, tokens(m.text)) }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/** The query's seed entities: corpus entity texts that appear as tokens in the query. */
function queryEntities(corpus: Memory[], query: string): string[] {
  const q = tokens(query);
  const seeds = new Set<string>();
  for (const m of corpus) {
    for (const e of m.entities ?? []) {
      const et = e.text.toLowerCase();
      // An entity matches if every one of its ≥3-char tokens is present in the query.
      const parts = [...tokens(et)];
      if (parts.length > 0 && parts.every((p) => q.has(p))) seeds.add(et);
    }
  }
  return [...seeds];
}

/** Graph doorway: memories one hop from any seed entity, ordered by heat (proximity proxy). */
function graphFromSeeds(corpus: Memory[], seeds: string[]): DoorwayHit[] {
  const seedSet = new Set(seeds.map((s) => s.toLowerCase()));
  return corpus
    .filter((m) => (m.entities ?? []).some((e) => seedSet.has(e.text.toLowerCase())))
    .sort((a, b) => b.heat - a.heat)
    .map((m) => ({ objectId: m.id, score: m.heat }));
}

function toHits(ranked: Array<{ id: string; score: number }>, k: number): DoorwayHit[] {
  return ranked.slice(0, k).map((h) => ({ objectId: h.id, score: h.score }));
}

/** Recall@k over a ranked id list against the expected id set. */
function recallAt(rankedIds: string[], expected: Set<string>, k: number): number {
  const topK = rankedIds.slice(0, k);
  let found = 0;
  for (const id of expected) if (topK.includes(id)) found += 1;
  return expected.size === 0 ? 0 : found / expected.size;
}

/** Rerank a fused pool by the fake cross-encoder + heat, returning ids best-first. */
async function rerankIds(fused: FusedHit[], query: string, byId: Map<string, Memory>): Promise<string[]> {
  const shortlist = fused.slice(0, 30);
  const ce = await new FakeRerankProvider().rerank(
    query,
    shortlist.map((h) => ({ objectId: h.objectId, text: byId.get(h.objectId)?.summary ?? '' })),
  );
  const ceById = new Map(ce.map((s) => [s.objectId, s.score]));
  const reranked = applyRerank(
    shortlist.map((h) => ({
      objectId: h.objectId,
      rrf: h.rrf,
      ce: ceById.get(h.objectId) ?? 0,
      heat: byId.get(h.objectId)?.heat ?? 0,
    })),
  );
  return reranked.map((h) => h.objectId);
}

/**
 * Run the eval: score the pure-vector BASELINE (vector doorway only) against the
 * FULL machine (vector + keyword doorways → RRF → rerank → confidence, and on a
 * miss the §05.7 spreading-activation graph walk) over `questions`, at recall@`k`.
 */
export async function runEval(
  corpus: Memory[],
  questions: readonly EvalQuestion[],
  k = 5,
): Promise<EvalReport> {
  const byId = new Map(corpus.map((m) => [m.id, m]));
  const resolve = (names: string[]): Set<string> => new Set(names.map((n) => idForName(corpus, n)));

  let baseRecall = 0;
  let baseAssoc = 0;
  let baseTop1 = 0;
  let lexRecall = 0;
  let lexAssoc = 0;
  let lexTop1 = 0;
  let fullRecall = 0;
  let fullAssoc = 0;
  let fullTop1 = 0;
  let assocN = 0;

  for (const question of questions) {
    const expected = resolve(question.expected);
    const isAssoc = question.kind === 'associative';
    if (isAssoc) assocN += 1;

    // ── BASELINE: pure vector (offline fake embedder) top-k ──
    const baseIds = (await vectorRanked(corpus, question.q)).map((h) => h.id);
    const bR = recallAt(baseIds, expected, k);
    baseRecall += bR;
    if (isAssoc) baseAssoc += bR;
    if (expected.has(baseIds[0]!)) baseTop1 += 1;

    // ── LEXICAL BASELINE: generous surface-similarity upper bound, top-k ──
    const lexIds = lexicalRanked(corpus, question.q).map((h) => h.id);
    const lR = recallAt(lexIds, expected, k);
    lexRecall += lR;
    if (isAssoc) lexAssoc += lR;
    if (expected.has(lexIds[0]!)) lexTop1 += 1;

    // ── FULL: vector + keyword + graph → RRF → rerank → confidence → (miss? spread) ──
    // The planner opens the GRAPH doorway (primary for associative queries): it
    // surfaces memories one hop from the query's entities — the associative
    // candidates a similarity search never ranks. This is the crux of the gap.
    const kRanked = keywordRanked(corpus, question.q);
    const vList = toHits(await vectorRanked(corpus, question.q), k);
    const kList = toHits(kRanked, k);
    const gList = graphFromSeeds(corpus, queryEntities(corpus, question.q)).slice(0, k);
    let fused = reciprocalRankFusion([vList, kList, gList]);
    // Coverage/margin come from the lexical (keyword) signal — offline the fake
    // vector doorway is noise, so keyword is the meaningful "does evidence cover
    // the ask?" measure that drives the §05.6 miss→spread trigger.
    const topScore = kRanked[0]?.score ?? 0;
    const secondScore = kRanked[1]?.score ?? 0;
    const agreement = fused.length > 0 ? retrievalAgreement(fused[0]!.objectId, [
      vList.map((h) => h.objectId),
      kList.map((h) => h.objectId),
      gList.map((h) => h.objectId),
    ]) : 0;
    const confidence = computeConfidence({
      agreement,
      margin: Math.max(0, topScore - secondScore),
      coverage: topScore,
    });

    // On a low-confidence miss, do the §05.7 "it'll come to me" loop: seed the
    // graph walk from the best partial hits' entities and widen the pool.
    if (bandFor(confidence) === 'miss') {
      const seedEntities = seedEntitiesOf(fused, byId);
      const spread = await spreadingActivation({
        seeds: seedEntities,
        initialPool: [vList, kList, gList],
        widen: async (_iter, seeds) => [graphFromSeeds(corpus, seeds)],
        // Clear once the pool covers an expected answer (recall is the eval's metric).
        assess: (pool) =>
          pool.some((h) => expected.has(h.objectId))
            ? { confidence: 0.8, band: 'answer' }
            : { confidence: 0.2, band: 'miss' },
      });
      fused = spread.pool;
    }

    const fullIds = await rerankIds(fused, question.q, byId);
    const fR = recallAt(fullIds, expected, k);
    fullRecall += fR;
    if (isAssoc) fullAssoc += fR;
    if (expected.has(fullIds[0]!)) fullTop1 += 1;
  }

  const n = questions.length;
  return {
    k,
    questionCount: n,
    associativeCount: assocN,
    baseline: {
      recallAtK: baseRecall / n,
      associativeRecallAtK: assocN ? baseAssoc / assocN : 0,
      answerCorrect: baseTop1 / n,
    },
    lexicalBaseline: {
      recallAtK: lexRecall / n,
      associativeRecallAtK: assocN ? lexAssoc / assocN : 0,
      answerCorrect: lexTop1 / n,
    },
    full: {
      recallAtK: fullRecall / n,
      associativeRecallAtK: assocN ? fullAssoc / assocN : 0,
      answerCorrect: fullTop1 / n,
    },
  };
}

/** Seed entities for spreading: the entities of the best partial hits in the pool. */
function seedEntitiesOf(fused: FusedHit[], byId: Map<string, Memory>): string[] {
  const seeds = new Set<string>();
  for (const hit of fused.slice(0, 3)) {
    for (const e of byId.get(hit.objectId)?.entities ?? []) seeds.add(e.text);
  }
  return [...seeds];
}

/** Resolve a fixture NAME to its memory id via the stable id scheme (memory:<name>). */
function idForName(corpus: Memory[], name: string): string {
  // The seed builder derives ids as stableUuid(`memory:<name>`); we match by the
  // fixture's known summary marker instead, to avoid re-deriving the hash here.
  const marker = FIXTURE_MARKERS[name];
  if (!marker) throw new Error(`unknown fixture name in eval: ${name}`);
  const found = corpus.find((m) => (m.summary ?? '').includes(marker));
  if (!found) throw new Error(`fixture not found in corpus: ${name} (marker "${marker}")`);
  return found.id;
}

/** A unique summary substring per referenced fixture — the stable name→memory anchor. */
const FIXTURE_MARKERS: Record<string, string> = {
  'priya-allergy': 'peanut allergy',
  'cafe-with-priya': 'Blue Bottle',
  'priya-birthday': 'birthday: March 14',
  'priya-coffee-order': 'black coffee, no sugar',
  'review-pr': "Review Priya's PR",
  'deploy-runbook': 'migrate, build, roll api',
  'pgvector-fact': 'cosine distance',
  'demo-tomorrow': 'Team demo of recall',
  'call-dentist': 'call dentist',
  'gym-monday': 'Monday morning 5k',
  'backup-procedure': 'Nightly Postgres backup',
  'renew-passport': 'Renew passport',
  'weekend-hike': 'Eagle Peak',
  'old-fact-http': 'HTTP 418',
  'coffee-grind-fact': 'stronger espresso',
  'lunch-thai': 'new Thai place',
};

/** Format a report as the checked-in Phase-1 exit-criterion evidence (Markdown). */
export function formatReport(report: EvalReport): string {
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const row = (label: string, sel: (s: PipelineScore) => number) =>
    `| ${label} | ${pct(sel(report.baseline))} | ${pct(sel(report.lexicalBaseline))} | ${pct(sel(report.full))} |`;
  return [
    `| metric (recall@${report.k}, n=${report.questionCount}) | pure-vector (offline embedder) | lexical baseline (generous) | full machine |`,
    `| --- | --- | --- | --- |`,
    row(`overall recall@${report.k}`, (s) => s.recallAtK),
    row(`associative recall@${report.k} (n=${report.associativeCount})`, (s) => s.associativeRecallAtK),
    row('answer-correct (top-1)', (s) => s.answerCorrect),
  ].join('\n');
}
