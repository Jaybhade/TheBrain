import { createHash } from 'node:crypto';
import { tierForHeat } from '@thebrain/core';
import type { Entity, EntityRole, Memory, MemoryType } from '@thebrain/types';
import { CURRENT_ENCODER_VERSION } from '../modules/memory/encoder-version.js';

/**
 * Deterministic synthetic-persona corpus generator (#86).
 *
 * Produces a large (~240), internally-consistent body of fake memories for ONE
 * synthetic owner — the established "Priya"-adjacent persona (see
 * `apps/api/test/api.integration.test.ts` and the smaller dev seed in
 * `scripts/seed-data.ts`, #59) — so developers can debug recall / search / heat
 * / graph / consolidation against realistic data instead of an empty DB.
 *
 * This module is PURE and side-effect free. `buildSyntheticCorpus({ userId })`
 * always returns the SAME array (modulo the supplied userId), so a bug
 * reproduces identically for everyone and the corpus is unit-testable. The
 * DB-touching loader lives in `seed-synthetic.ts`.
 *
 * Determinism rules (invariant §2.6): NO `Math.random`, NO unseeded `Date.now`.
 * Everything derives from a numeric `seed` and a base `now` (both injected, with
 * fixed defaults). Ids are UUIDv5-style hashes of stable names; timestamps are
 * computed relative to `now`, back-dated across ~6 months.
 *
 * This is a DEV tool. It is never imported by the request/boot path.
 */

/** A fixed reference "now" so back-dated timestamps are deterministic by default. */
export const DEFAULT_CORPUS_NOW = Date.parse('2026-06-28T12:00:00.000Z');
/** The default deterministic seed. Any integer works; the corpus is stable per seed. */
export const DEFAULT_CORPUS_SEED = 0x5eed86;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** A fixed namespace UUID for deriving stable per-item ids (RFC 4122 v5-style). */
const CORPUS_NAMESPACE = 'a3f1e2d4-5c6b-4a7e-9f80-112233445566';

/**
 * Deterministic UUIDv5-style id from a name within {@link CORPUS_NAMESPACE}. Same
 * name → same uuid on every run, so item ids and their cross-links stay stable
 * without `randomUUID`.
 */
export function corpusUuid(name: string): string {
  const ns = Buffer.from(CORPUS_NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The stable idempotency-key for corpus item n (used by the loader). */
export function corpusIdempotencyKey(n: number): string {
  return corpusUuid(`synthetic:idempotency:${n}`);
}

/**
 * A tiny deterministic PRNG (mulberry32). Seeded once; `next()` yields a float in
 * [0, 1). Used only to add plausible *jitter* (heat/salience wobble, hour offsets)
 * — never for structure, so the corpus stays coherent and reproducible.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ── The recurring cast (people / places / orgs / projects) ─────────────────
 * A stable set of entities threaded through the corpus so graph/association and
 * entity-filter work has something to bite on. Names are reused across many
 * memories; each mention becomes a typed graph-node candidate.                */

interface CastMember {
  text: string;
  role: EntityRole;
}

const CAST: Record<string, CastMember> = {
  priya: { text: 'Priya', role: 'person' }, // partner, reused from the test persona
  marcus: { text: 'Marcus', role: 'person' }, // manager
  dana: { text: 'Dana', role: 'person' }, // coworker
  sam: { text: 'Sam', role: 'person' }, // coworker
  office: { text: 'the Portland office', role: 'place' },
  bluebottle: { text: 'Blue Bottle', role: 'place' },
  riverside: { text: 'Riverside trail', role: 'place' },
  acme: { text: 'Acme', role: 'organization' }, // employer
  atlas: { text: 'Project Atlas', role: 'concept' }, // the flagship project
  mnemo: { text: 'MNEMO', role: 'concept' }, // the product
};

/** Turn cast keys into structured `Entity[]` (all `thing`-role-agnostic nodes). */
function entitiesFor(keys: readonly string[]): Entity[] {
  return keys.map((key) => {
    const member = CAST[key];
    if (!member) throw new Error(`unknown cast member: ${key}`);
    return {
      key: member.text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-'),
      text: member.text,
      role: member.role,
      resolved: false,
    };
  });
}

/** The minimal per-item spec; {@link buildSyntheticCorpus} fills the rest. */
interface ItemSpec {
  /** Stable unique name — drives the id, so it must never change once shipped. */
  name: string;
  type: MemoryType;
  text: string;
  summary: string;
  /** Days before `now` this memory was created (back-dating). */
  createdDaysAgo: number;
  /** Optional hour-of-day offset within that day, for temporal-cluster realism. */
  hourOffset?: number;
  /** Baseline heat before per-item jitter; clamped to [0, 1]. */
  heat: number;
  salience: number;
  confidence: number;
  accessCount: number;
  entities?: readonly string[];
  tags?: readonly string[];
  isPrivate?: boolean;
  typeAttrs: Record<string, unknown>;
  /** Names of other items to link to. Resolved to ids by the builder. */
  linksTo?: ReadonlyArray<{ name: string; relation: string; weight: number }>;
}

/* ── Corpus construction ────────────────────────────────────────────────────
 * Assembled from small generators, each producing a coherent slice of the
 * persona's ~6-month life. The result is concatenated in a fixed order.       */

function iso(now: number, daysAgo: number, hourOffset = 0): string {
  return new Date(now - daysAgo * DAY_MS + hourOffset * HOUR_MS).toISOString();
}

/**
 * Twice-weekly running episodes on the Riverside trail — a steady episodic
 * backbone spanning the full ~6 months (~52 runs). Distances follow a fixed
 * pattern so the corpus stays deterministic and coherent.
 */
function runningLog(now: number): ItemSpec[] {
  const specs: ItemSpec[] = [];
  const pattern = [5, 6, 4, 7, 5, 8, 6, 5, 9, 6, 7]; // repeating, deterministic
  const RUNS = 52;
  for (let i = 0; i < RUNS; i++) {
    const daysAgo = 3 + i * 3 + Math.floor(i / 2); // ~twice a week, walking back
    if (daysAgo > 180) break;
    const km = pattern[i % pattern.length]!;
    specs.push({
      name: `run-${i}`,
      type: 'episodic',
      text: `Went for a ${km}k run on the Riverside trail before work.`,
      summary: `${km}k morning run on the Riverside trail.`,
      createdDaysAgo: daysAgo,
      hourOffset: -5, // early morning
      heat: 0.5 - i * 0.008,
      salience: 0.35,
      confidence: 0.85,
      accessCount: i < 3 ? 2 : 0,
      entities: ['riverside'],
      tags: ['health', 'exercise', 'running'],
      typeAttrs: { eventTime: iso(now, daysAgo, -5), participants: [], location: 'Riverside trail' },
    });
  }
  return specs;
}

/**
 * Daily work journal — short episodic notes about the working day, weekdays only,
 * across the ~6 months. Reinforces the office/coworker cast and gives search and
 * heat-decay a dense body of mid-tier episodic data to rank over.
 */
function workJournal(now: number): ItemSpec[] {
  const specs: ItemSpec[] = [];
  const notes = [
    'Cleared the review queue and merged two PRs.',
    'Long debugging session on an Atlas search regression.',
    'Wrote docs for the ingestion pipeline.',
    'Pairing with Sam on flaky integration tests.',
    'Refactored the heat-recompute worker with Dana.',
    'Sync with Marcus on the roadmap.',
    'Cut a patch release and watched the dashboards.',
    'Investigated a slow query, added an index.',
    'Interviewed a backend candidate with Dana.',
    'Planned the next sprint at the Portland office.',
  ];
  const casts: ReadonlyArray<readonly string[]> = [
    ['office'],
    ['atlas', 'office'],
    ['mnemo'],
    ['sam', 'office'],
    ['dana', 'office'],
    ['marcus', 'office'],
    ['mnemo'],
    ['atlas'],
    ['dana', 'office'],
    ['office'],
  ];
  const DAYS = 60;
  for (let i = 0; i < DAYS; i++) {
    const daysAgo = 2 + i * 3; // every ~3 days, walking back ~6 months
    if (daysAgo > 180) break;
    const idx = i % notes.length;
    specs.push({
      name: `workday-${i}`,
      type: 'episodic',
      text: `Work day at the Portland office: ${notes[idx]!}`,
      summary: notes[idx]!,
      createdDaysAgo: daysAgo,
      hourOffset: -3,
      heat: 0.4 - i * 0.005,
      salience: 0.3,
      confidence: 0.8,
      accessCount: i < 2 ? 1 : 0,
      entities: casts[idx]!,
      tags: ['work', 'journal'],
      typeAttrs: {
        eventTime: iso(now, daysAgo, -3),
        participants: [],
        location: 'the Portland office',
      },
    });
  }
  return specs;
}

/**
 * Project Atlas standups — a recurring work thread that gives the graph a dense
 * hub (office · Marcus · Dana · Sam · Project Atlas) and realistic heat decay.
 */
function projectAtlasLog(now: number): ItemSpec[] {
  const specs: ItemSpec[] = [];
  const topics = [
    'scoped the Atlas ingestion rewrite',
    'debated the Atlas schema migration',
    'reviewed Atlas latency numbers',
    'planned the Atlas beta rollout',
    'triaged Atlas bug reports',
    'cut the Atlas release branch',
    'retro on the Atlas incident',
    'estimated the next Atlas milestone',
    'paired with Dana on Atlas search',
    'demoed Atlas recall to Marcus',
    'wrote the Atlas launch checklist',
    'closed out the Atlas beta feedback',
  ];
  // Weekly standups across ~6 months; topics cycle through the fixed list.
  const WEEKS = 24;
  for (let i = 0; i < WEEKS; i++) {
    const daysAgo = 5 + i * 7; // weekly, walking back ~6 months
    const topic = topics[i % topics.length]!;
    specs.push({
      name: `atlas-standup-${i}`,
      type: 'episodic',
      text: `Standup at the Portland office: ${topic} with Marcus, Dana and Sam.`,
      summary: `Atlas standup — ${topic}.`,
      createdDaysAgo: daysAgo,
      hourOffset: -2,
      heat: 0.6 - i * 0.02,
      salience: 0.5,
      confidence: 0.85,
      accessCount: i < 2 ? 3 : 1,
      entities: ['office', 'marcus', 'dana', 'sam', 'atlas'],
      tags: ['work', 'standup', 'atlas'],
      typeAttrs: {
        eventTime: iso(now, daysAgo, -2),
        participants: ['Marcus', 'Dana', 'Sam'],
        location: 'the Portland office',
      },
    });
  }
  return specs;
}

/** Coffee dates with Priya at Blue Bottle — the personal/social thread. */
function priyaLog(now: number): ItemSpec[] {
  const specs: ItemSpec[] = [];
  const beats = [
    'planned the launch celebration',
    'talked through the apartment move',
    'caught up after her work trip',
    'planned a weekend hike together',
    'celebrated her promotion',
    'sketched summer travel ideas',
    'talked about adopting a cat',
    'debriefed the family dinner',
  ];
  for (let i = 0; i < beats.length; i++) {
    const daysAgo = 6 + i * 20;
    specs.push({
      name: `priya-coffee-${i}`,
      type: 'episodic',
      text: `Had coffee with Priya at Blue Bottle and ${beats[i]!}.`,
      summary: `Coffee with Priya — ${beats[i]!}.`,
      createdDaysAgo: daysAgo,
      heat: 0.55 - i * 0.04,
      salience: 0.55,
      confidence: 0.9,
      accessCount: i < 2 ? 4 : 1,
      entities: ['priya', 'bluebottle'],
      tags: ['priya', 'social'],
      typeAttrs: {
        eventTime: iso(now, daysAgo),
        participants: ['Priya'],
        location: 'Blue Bottle',
      },
      linksTo: i === 0 ? [{ name: 'priya-allergy', relation: 'about', weight: 0.6 }] : undefined,
    });
  }
  return specs;
}

/** Stable semantic facts about the persona's world — the "needle" layer. */
function semanticFacts(): ItemSpec[] {
  return [
    {
      name: 'priya-allergy',
      type: 'semantic',
      text: 'Priya is allergic to peanuts.',
      summary: 'Priya has a peanut allergy.',
      createdDaysAgo: 150,
      heat: 0.9,
      salience: 0.95,
      confidence: 0.98,
      accessCount: 14,
      entities: ['priya'],
      tags: ['health', 'priya', 'allergy', 'needle'],
      typeAttrs: { subject: 'Priya', predicate: 'is allergic to peanuts' },
    },
    {
      name: 'priya-birthday',
      type: 'semantic',
      text: "Priya's birthday is on March 14th.",
      summary: "Priya's birthday: March 14.",
      createdDaysAgo: 140,
      heat: 0.68,
      salience: 0.7,
      confidence: 0.9,
      accessCount: 6,
      entities: ['priya'],
      tags: ['priya', 'dates', 'needle'],
      typeAttrs: { subject: 'Priya', predicate: 'birthday is March 14' },
    },
    {
      name: 'wifi-password',
      type: 'semantic',
      text: 'The office wifi password is hunter2-atlas.',
      summary: 'Office wifi password: hunter2-atlas.',
      createdDaysAgo: 120,
      heat: 0.5,
      salience: 0.5,
      confidence: 0.95,
      accessCount: 5,
      entities: ['office'],
      tags: ['work', 'reference', 'needle'],
      typeAttrs: { subject: 'office wifi', predicate: 'password is hunter2-atlas' },
    },
    {
      name: 'manager-fact',
      type: 'semantic',
      text: 'Marcus is my manager at Acme and prefers async updates.',
      summary: 'Marcus is my manager at Acme; prefers async.',
      createdDaysAgo: 160,
      heat: 0.55,
      salience: 0.6,
      confidence: 0.92,
      accessCount: 4,
      entities: ['marcus', 'acme'],
      tags: ['work', 'people', 'needle'],
      typeAttrs: { subject: 'Marcus', predicate: 'is my manager at Acme' },
    },
    {
      name: 'car-fact',
      type: 'semantic',
      text: 'My car is a blue 2019 Honda Civic, plate 7XYZ123.',
      summary: 'Car: blue 2019 Honda Civic, 7XYZ123.',
      createdDaysAgo: 170,
      heat: 0.3,
      salience: 0.4,
      confidence: 0.95,
      accessCount: 2,
      tags: ['personal', 'reference', 'needle'],
      typeAttrs: { subject: 'my car', predicate: 'is a blue 2019 Honda Civic' },
    },
    {
      name: 'pgvector-fact',
      type: 'semantic',
      text: 'pgvector supports cosine distance via the <=> operator.',
      summary: 'pgvector: cosine distance with <=>.',
      createdDaysAgo: 100,
      heat: 0.4,
      salience: 0.45,
      confidence: 0.9,
      entities: ['mnemo'],
      accessCount: 3,
      tags: ['tech', 'database'],
      typeAttrs: { subject: 'pgvector', predicate: 'supports cosine distance' },
    },
    {
      name: 'salary-private',
      type: 'semantic',
      text: 'My base salary at Acme is confidential and must stay on-device.',
      summary: 'Base salary (private).',
      createdDaysAgo: 130,
      heat: 0.35,
      salience: 0.6,
      confidence: 0.95,
      accessCount: 2,
      entities: ['acme'],
      isPrivate: true,
      tags: ['finance', 'private'],
      typeAttrs: { subject: 'me', predicate: 'has a confidential salary' },
    },
    {
      name: 'http-teapot',
      type: 'semantic',
      text: 'HTTP 418 means "I\'m a teapot".',
      summary: 'HTTP 418 = teapot.',
      createdDaysAgo: 175,
      heat: 0.06,
      salience: 0.2,
      confidence: 0.95,
      accessCount: 0,
      tags: ['tech', 'trivia'],
      typeAttrs: { subject: 'HTTP 418', predicate: "means I'm a teapot" },
    },
  ];
}

/**
 * A deliberate belief CONTRADICTION for belief-migration debugging (§08.7): an
 * earlier fact about the same subject (Dana's role) later superseded by a
 * contradicting one. Both are tagged `contradiction` so they are findable.
 */
function contradictionPair(): ItemSpec[] {
  return [
    {
      name: 'dana-role-old',
      type: 'semantic',
      text: 'Dana works in marketing at Acme.',
      summary: 'Dana is in marketing.',
      createdDaysAgo: 165,
      heat: 0.18,
      salience: 0.4,
      confidence: 0.7,
      accessCount: 1,
      entities: ['dana', 'acme'],
      tags: ['work', 'people', 'contradiction'],
      typeAttrs: { subject: 'Dana', predicate: 'works in marketing' },
    },
    {
      name: 'dana-role-new',
      type: 'semantic',
      text: 'Dana switched teams — she is now an engineer on Project Atlas.',
      summary: 'Dana is now an engineer on Atlas.',
      createdDaysAgo: 35,
      heat: 0.6,
      salience: 0.6,
      confidence: 0.9,
      accessCount: 3,
      entities: ['dana', 'atlas', 'acme'],
      tags: ['work', 'people', 'contradiction'],
      typeAttrs: { subject: 'Dana', predicate: 'is an engineer on Project Atlas' },
      linksTo: [{ name: 'dana-role-old', relation: 'contradicts', weight: 0.9 }],
    },
  ];
}

/**
 * A near-duplicate CLUSTER — three fragments of the SAME event captured minutes
 * apart, for compaction/dedup debugging (§08). All tagged `near-duplicate`.
 */
function nearDuplicateCluster(now: number): ItemSpec[] {
  const daysAgo = 45;
  const fragments = [
    'Locked the Atlas beta launch date for next month.',
    'We set the Atlas beta launch for next month at standup.',
    'Atlas beta ships next month — date is locked.',
  ];
  return fragments.map((text, i) => ({
    name: `atlas-launch-dup-${i}`,
    type: 'episodic' as const,
    text,
    summary: 'Atlas beta launch date locked for next month.',
    createdDaysAgo: daysAgo,
    hourOffset: i * -0.1, // minutes apart, same morning
    heat: 0.58 - i * 0.01,
    salience: 0.5,
    confidence: 0.85,
    accessCount: 2,
    entities: ['atlas', 'office'],
    tags: ['work', 'atlas', 'near-duplicate'],
    typeAttrs: {
      eventTime: iso(now, daysAgo, i * -0.1),
      participants: ['Marcus', 'Dana'],
      location: 'the Portland office',
    },
  }));
}

/**
 * A temporal BURST — many captures on ONE day (a conference), for "what happened
 * last Tuesday" temporal recall. All tagged `temporal-burst`, same `createdDaysAgo`.
 */
function conferenceBurst(now: number): ItemSpec[] {
  const daysAgo = 60;
  const moments = [
    { text: 'Registered and grabbed coffee at the systems conference.', hour: -4 },
    { text: 'Keynote at the conference: the future of on-device memory.', hour: -3 },
    { text: 'Great conference talk on vector search and pgvector internals.', hour: -1 },
    { text: 'Hallway chat with a founder building something like MNEMO.', hour: 0.5 },
    { text: 'Conference lunch panel on privacy-preserving AI.', hour: 1 },
    { text: 'Afternoon workshop: tuning HNSW recall vs. latency.', hour: 3 },
    { text: 'Closing drinks at the conference; swapped notes with Sam.', hour: 6 },
  ];
  return moments.map((m, i) => ({
    name: `conference-burst-${i}`,
    type: 'episodic' as const,
    text: m.text,
    summary: m.text,
    createdDaysAgo: daysAgo,
    hourOffset: m.hour,
    heat: 0.34 - i * 0.005,
    salience: 0.45,
    confidence: 0.8,
    accessCount: 1,
    entities: i >= 3 ? (['mnemo', 'sam'] as const) : undefined,
    tags: ['work', 'learning', 'conference', 'temporal-burst'],
    typeAttrs: {
      eventTime: iso(now, daysAgo, m.hour),
      participants: i === 6 ? ['Sam'] : [],
      location: 'Convention Center',
    },
  }));
}

/** Prospective intentions — a spread of past-due, armed, and cancelled triggers. */
function prospectiveItems(): ItemSpec[] {
  return [
    {
      name: 'demo-tomorrow',
      type: 'prospective',
      text: 'Demo the recall feature to the team tomorrow at 10am.',
      summary: 'Team demo of recall tomorrow 10am.',
      createdDaysAgo: 1,
      heat: 0.85,
      salience: 0.85,
      confidence: 0.9,
      accessCount: 8,
      entities: ['mnemo', 'office'],
      tags: ['work', 'demo', 'reminder'],
      typeAttrs: { triggerSpec: 'tomorrow 10:00', fireState: 'armed' },
    },
    {
      name: 'review-priya-pr',
      type: 'prospective',
      text: "Review Priya's pull request this afternoon.",
      summary: "Review Priya's PR this afternoon.",
      createdDaysAgo: 1,
      heat: 0.72,
      salience: 0.6,
      confidence: 0.85,
      accessCount: 3,
      entities: ['priya'],
      tags: ['work', 'reminder', 'priya'],
      typeAttrs: { triggerSpec: 'this afternoon', fireState: 'armed' },
    },
    {
      name: 'call-dentist',
      type: 'prospective',
      text: 'Call the dentist on Friday to reschedule the cleaning.',
      summary: 'Friday: call dentist to reschedule.',
      createdDaysAgo: 3,
      heat: 0.5,
      salience: 0.55,
      confidence: 0.9,
      accessCount: 2,
      tags: ['personal', 'reminder', 'health'],
      typeAttrs: { triggerSpec: 'Friday', fireState: 'armed' },
    },
    {
      name: 'water-plants',
      type: 'prospective',
      text: 'Water the plants every Sunday.',
      summary: 'Sunday: water the plants.',
      createdDaysAgo: 10,
      heat: 0.3,
      salience: 0.4,
      confidence: 0.85,
      accessCount: 5,
      tags: ['home', 'routine'],
      typeAttrs: { triggerSpec: 'every Sunday', fireState: 'armed' },
    },
    {
      name: 'renew-passport',
      type: 'prospective',
      text: 'Renew passport before the fall trip with Priya.',
      summary: 'Renew passport before fall trip.',
      createdDaysAgo: 26,
      heat: 0.16,
      salience: 0.5,
      confidence: 0.8,
      accessCount: 1,
      entities: ['priya'],
      tags: ['personal', 'travel'],
      typeAttrs: { triggerSpec: 'before fall', fireState: 'armed' },
    },
    {
      name: 'submit-expenses',
      type: 'prospective',
      text: 'Submit last quarter Acme expenses (already done).',
      summary: 'Submit Q expenses (fired).',
      createdDaysAgo: 40,
      heat: 0.08,
      salience: 0.3,
      confidence: 0.85,
      accessCount: 1,
      entities: ['acme'],
      tags: ['work', 'finance'],
      typeAttrs: { triggerSpec: 'end of quarter', fireState: 'fired' },
    },
    {
      name: 'cancelled-drycleaning',
      type: 'prospective',
      text: 'Pick up dry cleaning (no longer needed).',
      summary: 'Dry cleaning pickup (cancelled).',
      createdDaysAgo: 50,
      heat: 0.05,
      salience: 0.2,
      confidence: 0.7,
      accessCount: 0,
      tags: ['personal', 'errand'],
      typeAttrs: { triggerSpec: 'last Tuesday', fireState: 'cancelled' },
    },
  ];
}

/** Emotional traces — a spread of valence/arousal across the timeline. */
function emotionalItems(): ItemSpec[] {
  return [
    {
      name: 'gratitude-team',
      type: 'emotional',
      text: 'Grateful for the team rallying together before the Atlas launch.',
      summary: 'Gratitude for the team pre-launch.',
      createdDaysAgo: 3,
      heat: 0.66,
      salience: 0.5,
      confidence: 0.8,
      entities: ['atlas'],
      accessCount: 2,
      tags: ['feelings', 'work'],
      typeAttrs: { valence: 0.9, arousal: 0.4, triggerTopic: 'launch' },
    },
    {
      name: 'standup-anxiety',
      type: 'emotional',
      text: 'Felt anxious right before the demo standup, then relieved it went well.',
      summary: 'Anxiety before the demo, relief afterwards.',
      createdDaysAgo: 8,
      heat: 0.45,
      salience: 0.5,
      confidence: 0.8,
      accessCount: 1,
      tags: ['work', 'feelings'],
      typeAttrs: { valence: -0.4, arousal: 0.8, triggerTopic: 'demo' },
    },
    {
      name: 'proud-demo',
      type: 'emotional',
      text: 'Felt genuinely proud when the recall demo landed without a hitch.',
      summary: 'Pride after a clean recall demo.',
      createdDaysAgo: 20,
      heat: 0.3,
      salience: 0.4,
      confidence: 0.75,
      entities: ['mnemo'],
      accessCount: 1,
      tags: ['feelings', 'work'],
      typeAttrs: { valence: 0.8, arousal: 0.6, triggerTopic: 'demo' },
    },
    {
      name: 'overwhelmed-private',
      type: 'emotional',
      text: 'Reflected privately on feeling overwhelmed by the launch crunch.',
      summary: 'Felt overwhelmed by launch crunch (private).',
      createdDaysAgo: 55,
      heat: 0.12,
      salience: 0.3,
      confidence: 0.7,
      accessCount: 0,
      isPrivate: true,
      tags: ['feelings', 'private'],
      typeAttrs: { valence: -0.7, arousal: 0.5, triggerTopic: 'launch' },
    },
    {
      name: 'excited-move',
      type: 'emotional',
      text: 'Excited and a little nervous about moving in with Priya.',
      summary: 'Excited/nervous about the move with Priya.',
      createdDaysAgo: 70,
      heat: 0.14,
      salience: 0.5,
      confidence: 0.75,
      entities: ['priya'],
      accessCount: 1,
      tags: ['feelings', 'priya', 'personal'],
      typeAttrs: { valence: 0.6, arousal: 0.7, triggerTopic: 'moving in' },
    },
    {
      name: 'nervous-day-one',
      type: 'emotional',
      text: 'Was nervous on the first day of Project Atlas.',
      summary: 'Nervous on Atlas day one.',
      createdDaysAgo: 175,
      heat: 0.02,
      salience: 0.2,
      confidence: 0.6,
      entities: ['atlas'],
      accessCount: 0,
      tags: ['feelings'],
      typeAttrs: { valence: -0.3, arousal: 0.6, triggerTopic: 'new project' },
    },
  ];
}

/** Procedural how-tos — stable reference knowledge, varied heat. */
function proceduralItems(): ItemSpec[] {
  return [
    {
      name: 'deploy-runbook',
      type: 'procedural',
      text: 'Deploy runbook: run migrations, build images, then roll the api service.',
      summary: 'Deploy steps: migrate, build, roll api.',
      createdDaysAgo: 12,
      heat: 0.55,
      salience: 0.7,
      confidence: 0.95,
      accessCount: 7,
      entities: ['mnemo'],
      tags: ['work', 'runbook', 'deploy'],
      typeAttrs: {
        appliesTo: 'production deploy',
        steps: [
          'Run database migrations',
          'Build the api and admin images',
          'Roll the api service',
          'Verify /api/health is green',
        ],
      },
    },
    {
      name: 'onboarding-procedure',
      type: 'procedural',
      text: 'To onboard a new engineer: grant repo access, pair on dev setup, assign a starter issue.',
      summary: 'Onboarding: access, pairing, starter issue.',
      createdDaysAgo: 90,
      heat: 0.3,
      salience: 0.5,
      confidence: 0.9,
      accessCount: 2,
      entities: ['acme'],
      tags: ['work', 'process'],
      typeAttrs: {
        appliesTo: 'engineer onboarding',
        steps: ['Grant repo access', 'Pair on the dev setup', 'Assign a starter issue'],
      },
    },
    {
      name: 'espresso-procedure',
      type: 'procedural',
      text: 'Pulling a good espresso: grind fine, dose 18g, tamp level, aim for a 27s shot.',
      summary: 'Espresso: 18g fine, level tamp, 27s.',
      createdDaysAgo: 110,
      heat: 0.2,
      salience: 0.35,
      confidence: 0.8,
      accessCount: 3,
      tags: ['coffee', 'home'],
      typeAttrs: {
        appliesTo: 'making espresso at home',
        steps: ['Grind fine', 'Dose 18g', 'Tamp level', 'Pull a 27s shot'],
      },
    },
    {
      name: 'backup-procedure',
      type: 'procedural',
      text: 'Nightly backups dump Postgres and upload the archive off-site.',
      summary: 'Nightly Postgres backup off-site.',
      createdDaysAgo: 150,
      heat: 0.1,
      salience: 0.4,
      confidence: 0.9,
      accessCount: 1,
      entities: ['mnemo'],
      tags: ['ops', 'backup'],
      typeAttrs: {
        appliesTo: 'database backups',
        steps: ['Dump Postgres', 'Compress the archive', 'Upload off-site'],
      },
    },
    {
      name: 'incident-postmortem',
      type: 'procedural',
      text: 'Postmortem template: timeline, impact, root cause, action items.',
      summary: 'Postmortem: timeline, impact, root cause, actions.',
      createdDaysAgo: 160,
      heat: 0.08,
      salience: 0.5,
      confidence: 0.9,
      accessCount: 1,
      entities: ['atlas'],
      tags: ['work', 'process'],
      typeAttrs: {
        appliesTo: 'incident review',
        steps: ['Write the timeline', 'Assess impact', 'Find root cause', 'List action items'],
      },
    },
  ];
}

/** Assemble every slice into one ordered spec list. */
function allSpecs(now: number): ItemSpec[] {
  return [
    ...semanticFacts(),
    ...contradictionPair(),
    ...prospectiveItems(),
    ...emotionalItems(),
    ...proceduralItems(),
    ...priyaLog(now),
    ...projectAtlasLog(now),
    ...runningLog(now),
    ...workJournal(now),
    ...nearDuplicateCluster(now),
    ...conferenceBurst(now),
  ];
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/** Options for {@link buildSyntheticCorpus}. Both injected — no ambient clock/random. */
export interface CorpusOptions {
  /** The owner all memories are scoped to (invariant §2.1). */
  userId: string;
  /** Base "now" as epoch ms; back-dating is relative to this. Defaults to {@link DEFAULT_CORPUS_NOW}. */
  now?: number;
  /** PRNG seed for jitter. Defaults to {@link DEFAULT_CORPUS_SEED}. Same seed → identical corpus. */
  seed?: number;
}

/**
 * Build the deterministic synthetic-persona corpus. PURE: identical
 * `{ userId, now, seed }` always yields a deeply-equal array. `tier` is always
 * derived from `heat` via {@link tierForHeat} so the two never drift; heat and
 * salience carry a small seeded jitter so the distribution is non-trivial while
 * staying reproducible.
 */
export function buildSyntheticCorpus(options: CorpusOptions): Memory[] {
  const { userId } = options;
  const now = options.now ?? DEFAULT_CORPUS_NOW;
  const seed = options.seed ?? DEFAULT_CORPUS_SEED;
  const rand = mulberry32(seed);
  const idFor = (name: string): string => corpusUuid(`synthetic:memory:${name}`);

  return allSpecs(now).map((spec) => {
    const id = idFor(spec.name);
    const createdAt = iso(now, spec.createdDaysAgo, spec.hourOffset ?? 0);
    // Seeded jitter: ±0.03 heat, ±0.02 salience — coherent but non-trivial.
    const heat = clamp01(spec.heat + (rand() - 0.5) * 0.06);
    const salience = clamp01(spec.salience + (rand() - 0.5) * 0.04);
    const links = (spec.linksTo ?? []).map((link) => ({
      toId: idFor(link.name),
      relation: link.relation,
      weight: link.weight,
    }));

    const memory: Memory = {
      id,
      userId,
      // A synthetic single-object capture (#102): it is its own capture, so
      // parent_capture is its id and origin_text is its full text (the N=1 case).
      parentCapture: id,
      originText: spec.text,
      type: spec.type,
      status: 'active',
      encodeState: 'encoded',
      source: 'import',
      rawText: spec.text,
      text: spec.text,
      summary: spec.summary,
      heat,
      tier: tierForHeat(heat),
      salience,
      confidence: spec.confidence,
      accessCount: spec.accessCount,
      entities: entitiesFor(spec.entities ?? []),
      tags: [...(spec.tags ?? [])],
      links,
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      provenance: {
        origin: { source: 'import', at: createdAt },
        history: [],
      },
      typeAttrs: spec.typeAttrs,
      version: 1,
      // Seeded already-encoded (#103): stamp the current encoder so the backfill
      // treats synthetic rows as fresh, not stale.
      encoderVersion: CURRENT_ENCODER_VERSION,
      isPrivate: spec.isPrivate ?? false,
      createdAt,
      updatedAt: createdAt,
      lastAccessedAt: spec.accessCount > 0 ? createdAt : null,
      heatAt: createdAt,
      tierChangedAt: createdAt,
    };
    return memory;
  });
}
