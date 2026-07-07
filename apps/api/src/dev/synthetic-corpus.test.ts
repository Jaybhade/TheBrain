import { describe, expect, it } from 'vitest';
import { MEMORY_TYPES, TIERS } from '@thebrain/types';
import { tierForHeat } from '@thebrain/core';
import {
  DEFAULT_CORPUS_NOW,
  buildSyntheticCorpus,
} from './synthetic-corpus.js';

/**
 * Hermetic unit tests for the PURE synthetic-corpus generator (#86). No DB, no
 * network, no ambient clock/random — everything is fed a fixed userId/seed/now,
 * so these assert the acceptance criteria directly on the in-memory corpus.
 */

const USER_ID = '00000000-0000-0000-0000-000000000042';
const OTHER_USER = '00000000-0000-0000-0000-000000000099';

describe('buildSyntheticCorpus', () => {
  const corpus = buildSyntheticCorpus({ userId: USER_ID });

  it('produces a large, non-empty corpus (~200–400 target range)', () => {
    expect(corpus.length).toBeGreaterThanOrEqual(120);
    // The generator sits comfortably inside the issue's ~200–400 upper bound.
    expect(corpus.length).toBeLessThanOrEqual(400);
  });

  it('is deterministic — same seed → identical corpus', () => {
    expect(buildSyntheticCorpus({ userId: USER_ID })).toEqual(
      buildSyntheticCorpus({ userId: USER_ID }),
    );
  });

  it('is deterministic across an explicit seed/now too', () => {
    const a = buildSyntheticCorpus({ userId: USER_ID, seed: 7, now: DEFAULT_CORPUS_NOW });
    const b = buildSyntheticCorpus({ userId: USER_ID, seed: 7, now: DEFAULT_CORPUS_NOW });
    expect(a).toEqual(b);
  });

  it('varies with the seed (jitter actually depends on the seed)', () => {
    const a = buildSyntheticCorpus({ userId: USER_ID, seed: 1 });
    const b = buildSyntheticCorpus({ userId: USER_ID, seed: 2 });
    expect(a.map((m) => m.heat)).not.toEqual(b.map((m) => m.heat));
    // …but structure (ids/text/type) is seed-independent.
    expect(a.map((m) => m.id)).toEqual(b.map((m) => m.id));
    expect(a.map((m) => m.text)).toEqual(b.map((m) => m.text));
  });

  it('represents all five memory types in realistic proportions', () => {
    const counts = new Map<string, number>();
    for (const m of corpus) counts.set(m.type, (counts.get(m.type) ?? 0) + 1);
    for (const type of MEMORY_TYPES) {
      expect(counts.get(type) ?? 0).toBeGreaterThan(0);
    }
    // Episodic should dominate (it's the recurring-life backbone).
    const episodic = counts.get('episodic') ?? 0;
    for (const type of MEMORY_TYPES) {
      if (type === 'episodic') continue;
      expect(episodic).toBeGreaterThan(counts.get(type) ?? 0);
    }
  });

  it('spans all five tiers via tierForHeat(heat)', () => {
    const tiers = new Set(corpus.map((m) => tierForHeat(m.heat)));
    for (const tier of TIERS) expect(tiers.has(tier)).toBe(true);
  });

  it('keeps each tier consistent with its heat', () => {
    for (const m of corpus) expect(m.tier).toBe(tierForHeat(m.heat));
  });

  it('scopes every memory to the supplied userId', () => {
    for (const m of corpus) expect(m.userId).toBe(USER_ID);
    // A different owner threads through unchanged structure but its own userId.
    const other = buildSyntheticCorpus({ userId: OTHER_USER });
    for (const m of other) expect(m.userId).toBe(OTHER_USER);
    expect(other.map((m) => m.id)).toEqual(corpus.map((m) => m.id));
  });

  it('back-dates timestamps across ~6 months, none in the future', () => {
    const now = DEFAULT_CORPUS_NOW;
    const oldest = Math.min(...corpus.map((m) => Date.parse(m.createdAt)));
    for (const m of corpus) {
      expect(Date.parse(m.createdAt)).toBeLessThanOrEqual(now);
      expect(m.updatedAt).toBe(m.createdAt);
    }
    // Oldest memory is at least ~5 months back (issue asks for ~6).
    expect(now - oldest).toBeGreaterThan(150 * 24 * 60 * 60 * 1000);
  });

  it('has a recurring cast of entities (graph has something to bite on)', () => {
    const keys = new Set<string>();
    for (const m of corpus) for (const e of m.entities) keys.add(e.key);
    // Priya recurs across many memories.
    const priyaMentions = corpus.filter((m) => m.entities.some((e) => e.key === 'priya'));
    expect(priyaMentions.length).toBeGreaterThanOrEqual(5);
    expect(keys.has('priya')).toBe(true);
    expect(keys.has('project-atlas')).toBe(true);
  });

  it('includes ≥1 belief contradiction (tagged, contradicts-linked)', () => {
    const contradictions = corpus.filter((m) => m.tags.includes('contradiction'));
    expect(contradictions.length).toBeGreaterThanOrEqual(2);
    const linked = contradictions.filter((m) =>
      m.links.some((l) => l.relation === 'contradicts'),
    );
    expect(linked.length).toBeGreaterThanOrEqual(1);
  });

  it('includes ≥1 near-duplicate cluster (tagged, same summary)', () => {
    const dups = corpus.filter((m) => m.tags.includes('near-duplicate'));
    expect(dups.length).toBeGreaterThanOrEqual(2);
    const summaries = new Set(dups.map((m) => m.summary));
    expect(summaries.size).toBe(1); // fragments of ONE event
  });

  it('includes ≥1 temporal burst (many captures on one day)', () => {
    const burst = corpus.filter((m) => m.tags.includes('temporal-burst'));
    expect(burst.length).toBeGreaterThanOrEqual(3);
    const days = new Set(burst.map((m) => m.createdAt.slice(0, 10)));
    expect(days.size).toBe(1); // all on the same calendar day
  });

  it('includes needle facts a developer can smoke-test recall against', () => {
    const needles = corpus.filter((m) => m.tags.includes('needle'));
    expect(needles.length).toBeGreaterThanOrEqual(3);
    expect(corpus.some((m) => m.text === 'Priya is allergic to peanuts.')).toBe(true);
  });

  it('includes private memories that must never leave the box', () => {
    const privateOnes = corpus.filter((m) => m.isPrivate);
    expect(privateOnes.length).toBeGreaterThanOrEqual(1);
  });

  it('links only ever point at ids that exist in the corpus', () => {
    const ids = new Set(corpus.map((m) => m.id));
    for (const m of corpus) {
      for (const link of m.links) expect(ids.has(link.toId)).toBe(true);
    }
  });

  it('has unique ids and valid heat in [0, 1]', () => {
    const ids = new Set(corpus.map((m) => m.id));
    expect(ids.size).toBe(corpus.length);
    for (const m of corpus) {
      expect(m.heat).toBeGreaterThanOrEqual(0);
      expect(m.heat).toBeLessThanOrEqual(1);
    }
  });
});
