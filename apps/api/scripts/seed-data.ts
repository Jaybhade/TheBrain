import { createHash } from 'node:crypto';
import { tierForHeat } from '@thebrain/core';
import type { Entity, Memory, MemoryType } from '@thebrain/types';

/**
 * Deterministic fixture builder for the dev seed (#59). Pure and side-effect
 * free: `buildSeedMemories(userId)` always returns the SAME ~30 `Memory`
 * objects (modulo the supplied userId), so the seed corpus is reproducible and
 * unit-testable. The DB-touching script lives in `seed.ts`.
 *
 * Determinism rules: NO Math.random / Date.now. Ids are derived as UUIDv5-style
 * hashes of stable names; timestamps are computed relative to a FIXED reference
 * date so back-dating is reproducible.
 */

/** Fixed reference "now" so back-dated timestamps are deterministic. */
const REFERENCE_NOW = Date.parse('2026-06-28T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** A fixed namespace UUID for deriving stable per-fixture ids (RFC 4122 v5). */
const SEED_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

/**
 * Deterministic UUIDv5 from a name within {@link SEED_NAMESPACE}. Same name →
 * same uuid on every run, which keeps fixture ids and their cross-links stable
 * without `randomUUID`.
 */
export function stableUuid(name: string): string {
  const ns = Buffer.from(SEED_NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name).digest();
  // Set version (5) and RFC 4122 variant bits.
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** A back-dated ISO timestamp `daysAgo` days before the fixed reference now. */
function daysAgo(days: number): string {
  return new Date(REFERENCE_NOW - days * DAY_MS).toISOString();
}

/** The stable idempotency-key namespace for fixture n (used by seed.ts). */
export function seedIdempotencyKey(n: number): string {
  return stableUuid(`idempotency:${n}`);
}

/** The minimal per-fixture spec; the builder fills the rest of the `Memory`. */
interface FixtureSpec {
  type: MemoryType;
  text: string;
  summary: string;
  heat: number;
  salience: number;
  confidence: number;
  accessCount: number;
  /** Days before the reference now this memory was created. */
  createdDaysAgo: number;
  entities?: string[];
  tags?: string[];
  isPrivate?: boolean;
  typeAttrs: Record<string, unknown>;
  /** Names (not ids) of other fixtures to link to. Resolved to toIds below. */
  linksTo?: Array<{ name: string; relation: string; weight: number }>;
  source?: Memory['source'];
}

/**
 * The fixture corpus. ~30 memories spanning all five types in realistic
 * proportions (episodic + semantic dominate), with `heat` chosen to span every
 * tier. A small coherent "Priya" persona threads through the episodic/semantic
 * entries (reused from the integration test persona).
 *
 * Heats are chosen against TIER_THRESHOLDS { hot:0.8, warm:0.6, cool:0.4,
 * cold:0.2, frozen:0 } so all five tiers appear.
 */
const FIXTURES: Record<string, FixtureSpec> = {
  // ── hot (>= 0.8) ──────────────────────────────────────────────────────────
  'priya-allergy': {
    type: 'semantic',
    text: 'Priya is allergic to peanuts.',
    summary: 'Priya has a peanut allergy.',
    heat: 0.95,
    salience: 0.95,
    confidence: 0.98,
    accessCount: 12,
    createdDaysAgo: 2,
    entities: ['Priya', 'peanuts'],
    tags: ['health', 'priya', 'allergy'],
    typeAttrs: { subject: 'Priya', predicate: 'is allergic to peanuts' },
  },
  'demo-tomorrow': {
    type: 'prospective',
    text: 'Demo the recall feature to the team tomorrow at 10am.',
    summary: 'Team demo of recall tomorrow 10am.',
    heat: 0.9,
    salience: 0.85,
    confidence: 0.9,
    accessCount: 8,
    createdDaysAgo: 1,
    tags: ['work', 'demo', 'reminder'],
    typeAttrs: { triggerSpec: 'tomorrow 10:00', fireState: 'armed' },
  },
  'cafe-with-priya': {
    type: 'episodic',
    text: 'Had coffee with Priya at Blue Bottle and planned the launch.',
    summary: 'Coffee with Priya at Blue Bottle; planned the launch.',
    heat: 0.85,
    salience: 0.8,
    confidence: 0.9,
    accessCount: 6,
    createdDaysAgo: 1,
    entities: ['Priya', 'Blue Bottle'],
    tags: ['priya', 'social', 'launch'],
    typeAttrs: {
      eventTime: daysAgo(1),
      participants: ['Priya'],
      location: 'Blue Bottle Coffee',
    },
    linksTo: [{ name: 'priya-allergy', relation: 'about', weight: 0.7 }],
  },
  'standup-anxiety': {
    type: 'emotional',
    text: 'Felt anxious right before the demo standup, then relieved it went well.',
    summary: 'Anxiety before the demo, relief afterwards.',
    heat: 0.82,
    salience: 0.75,
    confidence: 0.8,
    accessCount: 5,
    createdDaysAgo: 1,
    tags: ['work', 'feelings'],
    typeAttrs: { valence: -0.4, arousal: 0.8, triggerTopic: 'demo' },
    linksTo: [{ name: 'demo-tomorrow', relation: 'about', weight: 0.6 }],
  },

  // ── warm (>= 0.6) ─────────────────────────────────────────────────────────
  'deploy-runbook': {
    type: 'procedural',
    text: 'Deploy runbook: run migrations, build images, then roll the api service.',
    summary: 'Deploy steps: migrate, build, roll api.',
    heat: 0.75,
    salience: 0.7,
    confidence: 0.95,
    accessCount: 7,
    createdDaysAgo: 4,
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
  'priya-birthday': {
    type: 'semantic',
    text: "Priya's birthday is on March 14th.",
    summary: "Priya's birthday: March 14.",
    heat: 0.7,
    salience: 0.65,
    confidence: 0.85,
    accessCount: 4,
    createdDaysAgo: 6,
    entities: ['Priya'],
    tags: ['priya', 'dates'],
    typeAttrs: { subject: 'Priya', predicate: 'birthday is March 14' },
    linksTo: [{ name: 'priya-allergy', relation: 'about', weight: 0.5 }],
  },
  'gym-monday': {
    type: 'episodic',
    text: 'Went for a 5k run on Monday morning before work.',
    summary: 'Monday morning 5k run.',
    heat: 0.68,
    salience: 0.55,
    confidence: 0.85,
    accessCount: 3,
    createdDaysAgo: 7,
    tags: ['health', 'exercise'],
    typeAttrs: { eventTime: daysAgo(7), participants: [], location: 'Riverside trail' },
  },
  'call-dentist': {
    type: 'prospective',
    text: 'Call the dentist on Friday to reschedule the cleaning.',
    summary: 'Friday: call dentist to reschedule.',
    heat: 0.65,
    salience: 0.6,
    confidence: 0.9,
    accessCount: 2,
    createdDaysAgo: 3,
    tags: ['personal', 'reminder', 'health'],
    typeAttrs: { triggerSpec: 'Friday', fireState: 'armed' },
  },
  'salary-private': {
    type: 'semantic',
    text: 'My current base salary is confidential and should stay on-device.',
    summary: 'Base salary (private).',
    heat: 0.62,
    salience: 0.6,
    confidence: 0.95,
    accessCount: 2,
    createdDaysAgo: 9,
    tags: ['finance', 'private'],
    isPrivate: true,
    typeAttrs: { subject: 'me', predicate: 'has a confidential salary' },
  },

  // ── cool (>= 0.4) ─────────────────────────────────────────────────────────
  'pgvector-fact': {
    type: 'semantic',
    text: 'pgvector stores embeddings and supports cosine distance via the <=> operator.',
    summary: 'pgvector: cosine distance with <=>.',
    heat: 0.55,
    salience: 0.5,
    confidence: 0.9,
    accessCount: 3,
    createdDaysAgo: 12,
    entities: ['pgvector'],
    tags: ['tech', 'database'],
    typeAttrs: { subject: 'pgvector', predicate: 'supports cosine distance' },
  },
  'lunch-thai': {
    type: 'episodic',
    text: 'Tried the new Thai place on 5th with the team for lunch.',
    summary: 'Team lunch at the new Thai place.',
    heat: 0.5,
    salience: 0.45,
    confidence: 0.8,
    accessCount: 2,
    createdDaysAgo: 14,
    tags: ['social', 'food', 'work'],
    typeAttrs: {
      eventTime: daysAgo(14),
      participants: ['team'],
      location: 'Thai place on 5th',
    },
  },
  'water-plants': {
    type: 'prospective',
    text: 'Water the plants every Sunday.',
    summary: 'Sunday: water the plants.',
    heat: 0.48,
    salience: 0.4,
    confidence: 0.85,
    accessCount: 5,
    createdDaysAgo: 10,
    tags: ['home', 'routine'],
    typeAttrs: { triggerSpec: 'every Sunday', fireState: 'armed' },
  },
  'onboarding-procedure': {
    type: 'procedural',
    text: 'To onboard a new engineer: grant repo access, pair on the dev setup, assign a starter issue.',
    summary: 'Onboarding: access, pairing, starter issue.',
    heat: 0.45,
    salience: 0.5,
    confidence: 0.9,
    accessCount: 2,
    createdDaysAgo: 16,
    tags: ['work', 'process'],
    typeAttrs: {
      appliesTo: 'engineer onboarding',
      steps: ['Grant repo access', 'Pair on the dev setup', 'Assign a starter issue'],
    },
  },
  'felt-proud': {
    type: 'emotional',
    text: 'Felt genuinely proud when the recall demo landed without a hitch.',
    summary: 'Pride after a clean recall demo.',
    heat: 0.42,
    salience: 0.4,
    confidence: 0.75,
    accessCount: 1,
    createdDaysAgo: 13,
    tags: ['feelings', 'work'],
    typeAttrs: { valence: 0.8, arousal: 0.6, triggerTopic: 'demo' },
    linksTo: [{ name: 'cafe-with-priya', relation: 'follows', weight: 0.4 }],
  },

  // ── cold (>= 0.2) ─────────────────────────────────────────────────────────
  'priya-coffee-order': {
    type: 'semantic',
    text: 'Priya takes her coffee black, no sugar.',
    summary: 'Priya: black coffee, no sugar.',
    heat: 0.35,
    salience: 0.35,
    confidence: 0.8,
    accessCount: 1,
    createdDaysAgo: 20,
    entities: ['Priya'],
    tags: ['priya', 'preferences'],
    typeAttrs: { subject: 'Priya', predicate: 'drinks black coffee' },
    linksTo: [{ name: 'cafe-with-priya', relation: 'about', weight: 0.5 }],
  },
  'old-conference': {
    type: 'episodic',
    text: 'Attended the systems conference and caught a great talk on vector search.',
    summary: 'Systems conference; vector-search talk.',
    heat: 0.32,
    salience: 0.4,
    confidence: 0.8,
    accessCount: 1,
    createdDaysAgo: 24,
    tags: ['work', 'learning'],
    typeAttrs: {
      eventTime: daysAgo(24),
      participants: [],
      location: 'Convention Center',
    },
  },
  'therapy-note': {
    type: 'emotional',
    text: 'Reflected privately on feeling overwhelmed by the launch crunch.',
    summary: 'Felt overwhelmed by launch crunch (private).',
    heat: 0.28,
    salience: 0.3,
    confidence: 0.7,
    accessCount: 1,
    createdDaysAgo: 22,
    tags: ['feelings', 'private'],
    isPrivate: true,
    typeAttrs: { valence: -0.7, arousal: 0.5, triggerTopic: 'launch' },
  },
  'backup-procedure': {
    type: 'procedural',
    text: 'Nightly backups dump Postgres and upload the archive off-site.',
    summary: 'Nightly Postgres backup off-site.',
    heat: 0.25,
    salience: 0.4,
    confidence: 0.9,
    accessCount: 1,
    createdDaysAgo: 28,
    tags: ['ops', 'backup'],
    typeAttrs: {
      appliesTo: 'database backups',
      steps: ['Dump Postgres', 'Compress the archive', 'Upload off-site'],
    },
  },
  'renew-passport': {
    type: 'prospective',
    text: 'Renew passport before the trip in the fall.',
    summary: 'Renew passport before fall trip.',
    heat: 0.22,
    salience: 0.5,
    confidence: 0.8,
    accessCount: 0,
    createdDaysAgo: 26,
    tags: ['personal', 'travel'],
    typeAttrs: { triggerSpec: 'before fall', fireState: 'armed' },
  },

  // ── frozen (< 0.2) ────────────────────────────────────────────────────────
  'first-commit': {
    type: 'episodic',
    text: 'Made the very first commit to TheBrain repo.',
    summary: 'First commit to TheBrain.',
    heat: 0.15,
    salience: 0.6,
    confidence: 0.9,
    accessCount: 0,
    createdDaysAgo: 40,
    tags: ['work', 'milestone'],
    typeAttrs: {
      eventTime: daysAgo(40),
      participants: [],
      location: 'home office',
    },
  },
  'old-fact-http': {
    type: 'semantic',
    text: 'HTTP 418 means "I\'m a teapot".',
    summary: 'HTTP 418 = teapot.',
    heat: 0.12,
    salience: 0.2,
    confidence: 0.95,
    accessCount: 0,
    createdDaysAgo: 45,
    tags: ['tech', 'trivia'],
    typeAttrs: { subject: 'HTTP 418', predicate: "means I'm a teapot" },
  },
  'cancelled-reminder': {
    type: 'prospective',
    text: 'Pick up dry cleaning (no longer needed).',
    summary: 'Dry cleaning pickup (cancelled).',
    heat: 0.08,
    salience: 0.2,
    confidence: 0.7,
    accessCount: 0,
    createdDaysAgo: 50,
    tags: ['personal', 'errand'],
    typeAttrs: { triggerSpec: 'last Tuesday', fireState: 'cancelled' },
  },
  'old-emotion': {
    type: 'emotional',
    text: 'Was nervous on the first day of the project.',
    summary: 'Nervous on day one.',
    // Coldest fixture — below the §06.2 FROZEN band (<0.04) so the corpus spans
    // every tier under the retuned thresholds (ADR-0003 / #130).
    heat: 0.02,
    salience: 0.2,
    confidence: 0.6,
    accessCount: 0,
    createdDaysAgo: 55,
    tags: ['feelings'],
    typeAttrs: { valence: -0.3, arousal: 0.6, triggerTopic: 'new project' },
  },

  // ── filler to reach ~30, spread across types/tiers ───────────────────────
  'standup-notes': {
    type: 'episodic',
    text: 'Daily standup: discussed the seed script and the memory browser.',
    summary: 'Standup: seed script + browser.',
    heat: 0.6,
    salience: 0.4,
    confidence: 0.8,
    accessCount: 2,
    createdDaysAgo: 5,
    tags: ['work', 'standup'],
    typeAttrs: { eventTime: daysAgo(5), participants: ['team'], location: 'office' },
  },
  'coffee-grind-fact': {
    type: 'semantic',
    text: 'A finer grind makes a stronger espresso.',
    summary: 'Finer grind → stronger espresso.',
    heat: 0.38,
    salience: 0.3,
    confidence: 0.7,
    accessCount: 1,
    createdDaysAgo: 18,
    tags: ['coffee', 'trivia'],
    typeAttrs: { subject: 'espresso', predicate: 'is stronger with a finer grind' },
  },
  'review-pr': {
    type: 'prospective',
    text: "Review Priya's pull request this afternoon.",
    summary: "Review Priya's PR this afternoon.",
    heat: 0.78,
    salience: 0.6,
    confidence: 0.85,
    accessCount: 3,
    createdDaysAgo: 1,
    entities: ['Priya'],
    tags: ['work', 'reminder', 'priya'],
    typeAttrs: { triggerSpec: 'this afternoon', fireState: 'armed' },
    linksTo: [{ name: 'priya-allergy', relation: 'about', weight: 0.3 }],
  },
  'incident-postmortem': {
    type: 'procedural',
    text: 'Postmortem template: timeline, impact, root cause, action items.',
    summary: 'Postmortem: timeline, impact, root cause, actions.',
    heat: 0.3,
    salience: 0.5,
    confidence: 0.9,
    accessCount: 1,
    createdDaysAgo: 30,
    tags: ['work', 'process'],
    typeAttrs: {
      appliesTo: 'incident review',
      steps: ['Write the timeline', 'Assess impact', 'Find root cause', 'List action items'],
    },
  },
  'weekend-hike': {
    type: 'episodic',
    text: 'Hiked Eagle Peak over the weekend; great views at the summit.',
    summary: 'Weekend hike up Eagle Peak.',
    heat: 0.44,
    salience: 0.45,
    confidence: 0.85,
    accessCount: 1,
    createdDaysAgo: 11,
    tags: ['outdoors', 'personal'],
    typeAttrs: { eventTime: daysAgo(11), participants: [], location: 'Eagle Peak' },
  },
  'gratitude-note': {
    type: 'emotional',
    text: 'Grateful for the team rallying together before the launch.',
    summary: 'Gratitude for the team pre-launch.',
    heat: 0.66,
    salience: 0.5,
    confidence: 0.8,
    accessCount: 2,
    createdDaysAgo: 3,
    tags: ['feelings', 'work'],
    typeAttrs: { valence: 0.9, arousal: 0.4, triggerTopic: 'launch' },
  },
};

/**
 * Map a fixture's human-friendly entity names to the structured `Entity[]` the
 * `Memory` contract now carries (#98). The seed is illustrative dev data, not
 * the real extraction stage, so each name becomes a `thing`-role, unresolved
 * node with a slug `key` (the encoder's extractor produces properly-typed roles
 * at runtime). Deterministic — preserves fixture order.
 */
function toSeedEntities(names: string[] | undefined): Entity[] {
  return (names ?? []).map((text) => ({
    key: text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-'),
    text,
    role: 'thing' as const,
    resolved: false,
  }));
}

/**
 * Build the deterministic seed corpus for a user. Pure: same `userId` always
 * yields a deeply-equal array. Ids and links are derived from stable fixture
 * names; `tier` is always derived from `heat` via {@link tierForHeat} so the two
 * never drift.
 */
export function buildSeedMemories(userId: string): Memory[] {
  const idFor = (name: string): string => stableUuid(`memory:${name}`);

  return Object.entries(FIXTURES).map(([name, spec]) => {
    const id = idFor(name);
    const createdAt = daysAgo(spec.createdDaysAgo);
    const links = (spec.linksTo ?? []).map((link) => ({
      toId: idFor(link.name),
      relation: link.relation,
      weight: link.weight,
    }));
    const source = spec.source ?? 'text';

    const memory: Memory = {
      id,
      userId,
      type: spec.type,
      status: 'active',
      encodeState: 'encoded',
      source,
      rawText: spec.text,
      text: spec.text,
      summary: spec.summary,
      heat: spec.heat,
      tier: tierForHeat(spec.heat),
      salience: spec.salience,
      confidence: spec.confidence,
      accessCount: spec.accessCount,
      entities: toSeedEntities(spec.entities),
      tags: spec.tags ?? [],
      links,
      rawRef: null,
      ttlAt: null,
      provenance: {
        origin: { source, at: createdAt },
        history: [],
      },
      typeAttrs: spec.typeAttrs,
      version: 1,
      isPrivate: spec.isPrivate ?? false,
      createdAt,
      updatedAt: createdAt,
      lastAccessedAt: spec.accessCount > 0 ? createdAt : null,
    };
    return memory;
  });
}
