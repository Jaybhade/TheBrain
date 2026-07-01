import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';
import { buildSeedMemories } from '../scripts/seed-data.js';

/**
 * Keyword doorway β (#136, ADR-0004 §05.3 β / §11.4) — integration suite.
 *
 * Proves the lexical doorway end-to-end against the dedicated `*_test` DB:
 *   - FTS (`websearch_to_tsquery` + `ts_rank_cd` + `ts_headline`) as the primary
 *     bm25-class scorer, ranking an exact token / ID query with a headline;
 *   - the `pg_trgm` fuzzy fallback (threshold 0.3) catching a MISSPELLED token
 *     that FTS's lexeme match misses (`reyez` → `Reyes`);
 *   - the owner (#110) / `status='active'` (#111) / `encode_state='encoded'`
 *     scope, so a tombstoned, another user's, or an unencoded row never surfaces.
 *
 * `searchByKeyword` returns `[{ memory, score, headline }]` (the `searchByVector`
 * shape + a headline); score is normalised to [0,1] and FTS hits rank above the
 * trigram fallback. This is doorway β ONLY — no fusion with vector (#80).
 *
 * Fixtures: the deterministic #59 seed corpus (`buildSeedMemories`) supplies the
 * "Priya" persona for FTS-ranking assertions; the typo / exclusion cases are
 * seeded from small dedicated fixtures (a "Dr. Reyes" memory the seed lacks, and
 * decoy rows in the excluded states) so the assertions are robust and hermetic.
 *
 * Same DB gate as the other integration suites (skips when no DB).
 */

const databaseUrl = process.env.DATABASE_URL;

/** Fast connectivity probe so an unreachable DB skips rather than hangs/fails. */
async function canConnect(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  const { default: postgres } = await import('postgres');
  const probe = postgres(url, { max: 1, connect_timeout: 3 });
  try {
    await probe`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}

const dbReachable = await canConnect(databaseUrl);

describe.skipIf(!dbReachable)('keyword doorway — FTS + pg_trgm (#136)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let db: typeof import('../src/db/client.js')['db'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let users: typeof import('../src/db/schema.js')['users'];

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const schemaMod = await import('../src/db/schema.js');
    sql = clientMod.sql;
    db = clientMod.db;
    memoryRepository = repoMod.memoryRepository;
    users = schemaMod.users;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Insert a bare users row (FK target for memories.user_id). */
  async function makeUser(): Promise<string> {
    const id = randomUUID();
    await db.insert(users).values({
      id,
      email: `keyword-${id}@test.thebrain.local`,
      displayName: 'Keyword User',
      passwordHash: 'x',
    });
    return id;
  }

  /** Persist the whole #59 seed corpus for `userId` (ids re-randomized so two
   * users can hold the corpus side by side without a unique-id clash). */
  async function seedCorpus(userId: string): Promise<Memory[]> {
    const corpus = buildSeedMemories(userId).map((m) => ({ ...m, id: randomUUID() }));
    for (const m of corpus) await memoryRepository.insert(m, randomUUID());
    return corpus;
  }

  /** A minimal encoded, active memory with the given text/summary. */
  function makeMemory(
    userId: string,
    text: string,
    summary: string | null,
    over: Partial<Memory> = {},
  ): Memory {
    const now = new Date().toISOString();
    return {
      id: randomUUID(),
      userId,
      type: 'semantic',
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: text,
      text,
      summary,
      heat: 0.5,
      tier: 'cool',
      salience: 0.5,
      confidence: 0.8,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      provenance: { origin: { source: 'text', at: now }, history: [] },
      typeAttrs: {},
      version: 1,
      isPrivate: false,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      heatAt: null,
      tierChangedAt: null,
      ...over,
    };
  }

  it('an exact-token query returns the right memory ranked TOP, with a headline (AC1)', async () => {
    const userId = await makeUser();
    // Seed the persona corpus (Priya threads through several rows) plus a
    // memory carrying a rare exact token / ID so ranking is unambiguous.
    await seedCorpus(userId);
    const codeMem = makeMemory(
      userId,
      'The staging deploy is gated behind incident code INC-42815 until signoff.',
      'Deploy gated by incident INC-42815.',
    );
    await memoryRepository.insert(codeMem, randomUUID());

    // Exact ID query: the only row containing this token must rank first.
    const idHits = await memoryRepository.searchByKeyword(userId, 'INC-42815', 10);
    expect(idHits.length).toBeGreaterThan(0);
    expect(idHits[0]!.memory.id).toBe(codeMem.id);
    expect(idHits[0]!.headline).toBeTruthy();
    expect(idHits[0]!.headline.length).toBeGreaterThan(0);
    expect(idHits[0]!.score).toBeGreaterThan(0);
    expect(idHits[0]!.score).toBeLessThanOrEqual(1);

    // Exact-token query over the persona: "peanuts" — the allergy fact (which has
    // "peanut" in both summary and text) should be the top FTS hit, above rows
    // that merely mention Priya.
    const tokenHits = await memoryRepository.searchByKeyword(userId, 'peanut allergy', 10);
    expect(tokenHits.length).toBeGreaterThan(0);
    expect(tokenHits[0]!.memory.text.toLowerCase()).toContain('peanut');
    expect(tokenHits[0]!.headline).toBeTruthy();
    // Scores are normalised to [0,1] and descend.
    const scores = tokenHits.map((h) => h.score);
    for (const s of scores) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
    }
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it('a misspelled token still matches via the trigram fallback (AC2)', async () => {
    const userId = await makeUser();
    // The seed lacks a "Reyes" — add the persona explicitly so the typo test is
    // deterministic (FTS lexeme match will NOT connect `reyez` → `Reyes`).
    const reyes = makeMemory(
      userId,
      'Followed up with Dr. Reyes about the annual checkup results.',
      'Dr. Reyes: annual checkup follow-up.',
    );
    await memoryRepository.insert(reyes, randomUUID());
    // A little noise so the fallback has to discriminate, not just return all.
    await memoryRepository.insert(
      makeMemory(userId, 'Bought groceries and cooked dinner.', 'Groceries + dinner.'),
      randomUUID(),
    );

    // Sanity: FTS ALONE misses the misspelling (proves the fallback is doing the
    // work, not FTS). websearch_to_tsquery('english','reyez') yields a lexeme
    // that does not match 'reyes'.
    const ftsOnly = await sql<{ id: string }[]>`
      SELECT id FROM memories
      WHERE user_id = ${userId}
        AND status = 'active'
        AND encode_state = 'encoded'
        AND search_tsv @@ websearch_to_tsquery('english', ${'reyez'})
    `;
    expect(ftsOnly.some((r) => r.id === reyes.id)).toBe(false);

    // The doorway, with its trigram fallback, DOES recover it.
    const hits = await memoryRepository.searchByKeyword(userId, 'reyez', 10);
    const found = hits.find((h) => h.memory.id === reyes.id);
    expect(found, 'expected the trigram fallback to recover Reyes from reyez').toBeDefined();
    expect(found!.score).toBeGreaterThanOrEqual(0);
    expect(found!.score).toBeLessThanOrEqual(1);
  });

  it('FTS hits outrank the trigram fallback for the same query', async () => {
    const userId = await makeUser();
    // One exact match (FTS) and one near-miss typo (trigram) for the same query.
    const exact = makeMemory(
      userId,
      'Reviewed the Kubernetes cluster autoscaler config.',
      'Kubernetes autoscaler config review.',
    );
    const fuzzy = makeMemory(
      userId,
      'Notes on the kubernets upgrade path.', // deliberate misspelling
      'Kubernets upgrade notes.',
    );
    await memoryRepository.insert(exact, randomUUID());
    await memoryRepository.insert(fuzzy, randomUUID());

    const hits = await memoryRepository.searchByKeyword(userId, 'kubernetes', 10);
    const exactPos = hits.findIndex((h) => h.memory.id === exact.id);
    const fuzzyPos = hits.findIndex((h) => h.memory.id === fuzzy.id);
    expect(exactPos).toBeGreaterThanOrEqual(0);
    // The FTS (exact) hit must come before the trigram-only (fuzzy) hit.
    if (fuzzyPos >= 0) {
      expect(exactPos).toBeLessThan(fuzzyPos);
      expect(hits[exactPos]!.score).toBeGreaterThanOrEqual(hits[fuzzyPos]!.score);
    }
  });

  it('tombstoned / unencoded / other-user rows never surface (AC3)', async () => {
    const userId = await makeUser();
    const otherUser = await makeUser();
    const needle = 'quokka'; // a rare token so only our decoys carry it

    const active = makeMemory(userId, `Saw a ${needle} at the zoo.`, `A ${needle} sighting.`);
    const tombstoned = makeMemory(userId, `A tombstoned ${needle} note.`, `Old ${needle}.`);
    const pending = makeMemory(userId, `A pending ${needle} note.`, `Pending ${needle}.`, {
      encodeState: 'pending',
    });
    const otherUsers = makeMemory(otherUser, `Another user's ${needle} note.`, `Their ${needle}.`);
    await memoryRepository.insert(active, randomUUID());
    await memoryRepository.insert(tombstoned, randomUUID());
    await memoryRepository.insert(pending, randomUUID());
    await memoryRepository.insert(otherUsers, randomUUID());
    // Flip the decoy to tombstoned AFTER insert (insert writes 'active').
    await memoryRepository.tombstone(userId, tombstoned.id);

    const hits = await memoryRepository.searchByKeyword(userId, needle, 50);
    const ids = new Set(hits.map((h) => h.memory.id));
    expect(ids.has(active.id)).toBe(true); // the only eligible row surfaces
    expect(ids.has(tombstoned.id)).toBe(false); // #111
    expect(ids.has(pending.id)).toBe(false); // encode_state guard
    expect(ids.has(otherUsers.id)).toBe(false); // #110
    expect(hits.length).toBe(1);
  });

  it('is owner-scoped — user B never sees user A\'s keyword hits (#110)', async () => {
    const userA = await makeUser();
    const userB = await makeUser();
    const needle = 'axolotl';
    const aMem = makeMemory(userA, `A note about an ${needle}.`, `${needle} note.`);
    const bMem = makeMemory(userB, `B note about an ${needle}.`, `${needle} note.`);
    await memoryRepository.insert(aMem, randomUUID());
    await memoryRepository.insert(bMem, randomUUID());

    const aHits = await memoryRepository.searchByKeyword(userA, needle, 10);
    expect(aHits.map((h) => h.memory.id)).toEqual([aMem.id]);

    const bHits = await memoryRepository.searchByKeyword(userB, needle, 10);
    expect(bHits.map((h) => h.memory.id)).toEqual([bMem.id]);
  });

  it('honours k and returns an empty list when nothing matches', async () => {
    const userId = await makeUser();
    await seedCorpus(userId);

    const capped = await memoryRepository.searchByKeyword(userId, 'Priya', 2);
    expect(capped.length).toBeLessThanOrEqual(2);

    const none = await memoryRepository.searchByKeyword(userId, 'zzzznotarealtoken', 10);
    expect(none).toEqual([]);
  });
});
