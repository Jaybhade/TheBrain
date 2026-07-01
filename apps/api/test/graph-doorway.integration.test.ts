import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Entity, Memory } from '@thebrain/types';
import { buildSeedMemories } from '../scripts/seed-data.js';

/**
 * Graph doorway γ (#138, ADR-0004 §05.3 γ / §11.4) — integration suite.
 *
 * Proves the associative doorway end-to-end against the dedicated `*_test` DB:
 * the index fan-out (`syncEntityGraph`) populating normalized entity nodes +
 * memory↔entity edges, and the recursive-CTE walk (`searchByGraph`) that recalls
 * BY RELATIONSHIP — "what connects to X" — capped at depth 2.
 *
 * Hop model (documented on `searchByGraph`): the walk seeds on entity NAMES,
 * `hops` counts MEMORY arrivals. Two memories A, B sharing entity X are EACH one
 * hop from a seed = X (A → X, B → X). So B is reachable from A within the walk:
 * seed A's entity → A's memory (hop 1) → A's other entities → B (hop 2), OR
 * directly seed X → {A, B} (both hop 1). `graph_prox = 1/(1+hops)` ranks 1-hop
 * above 2-hop.
 *
 * Fixtures: mostly a small DETERMINISTIC hand-seeded graph (so hop counts are
 * unambiguous), plus one assertion on the #59 seed corpus's shared-entity
 * ("Priya") cluster to satisfy the "test on the #59 seed corpus" AC.
 *
 * Hermetic, same DB gate as the other integration suites (skips when no DB).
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

describe.skipIf(!dbReachable)('graph doorway — entity/edge model + recursive-CTE walk (#138)', () => {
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
    // CASCADE clears memory_entities + entities via their FKs to memories/users.
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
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
      email: `graph-${id}@test.thebrain.local`,
      displayName: 'Graph User',
      passwordHash: 'x',
    });
    return id;
  }

  /** An `Entity` with the given surface text; `key` = its normalized slug. */
  function ent(text: string): Entity {
    return {
      key: text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-'),
      text,
      role: 'thing',
      resolved: false,
    };
  }

  /**
   * Insert a bare active+encoded memory for `userId` with the given text and
   * fan it out into the graph via `syncEntityGraph`. Returns the memory id.
   */
  async function seedMemory(
    userId: string,
    text: string,
    entityList: Entity[],
    overrides: Partial<Memory> = {},
  ): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const memory: Memory = {
      id,
      userId,
      type: 'semantic',
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: text,
      text,
      summary: text,
      heat: 0.5,
      tier: 'cool',
      salience: 0.5,
      confidence: 0.7,
      accessCount: 0,
      entities: entityList,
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
      ...overrides,
    };
    await memoryRepository.insert(memory, randomUUID());
    await memoryRepository.syncEntityGraph(userId, id, entityList);
    return id;
  }

  /**
   * The deterministic core graph:
   *   A — shares entity "Xavier" with — B  (both mention Xavier)
   *   B — shares entity "Yara"   with — C  (only B and C mention Yara)
   * So from seed "Xavier": A and B are hop-1 neighbours; C is hop-2 (via B→Yara→C).
   * A never mentions Yara, C never mentions Xavier.
   */
  async function seedCoreGraph(userId: string): Promise<{ a: string; b: string; c: string }> {
    const a = await seedMemory(userId, 'A talks about Xavier.', [ent('Xavier')]);
    const b = await seedMemory(userId, 'B talks about Xavier and Yara.', [ent('Xavier'), ent('Yara')]);
    const c = await seedMemory(userId, 'C talks about Yara.', [ent('Yara')]);
    return { a, b, c };
  }

  it('two memories sharing an entity are reachable from one another within 2 hops (AC1)', async () => {
    const userId = await makeUser();
    const { a, b } = await seedCoreGraph(userId);

    // Seed on Xavier — the entity A and B share. Both are direct (hop-1) neighbours.
    const hits = await memoryRepository.searchByGraph(userId, ['xavier'], { depth: 2 }, 10);
    const ids = hits.map((h) => h.memory.id);
    expect(ids).toContain(a);
    expect(ids).toContain(b);

    // And the walk from A's own entity reaches B within 2 hops (A → Xavier → B):
    // seeding A's entity set returns B as a neighbour.
    const fromA = await memoryRepository.searchByGraph(userId, ['xavier'], { depth: 2 }, 10);
    expect(fromA.map((h) => h.memory.id)).toContain(b);
    // Every returned neighbour is within depth 2.
    for (const h of hits) expect(h.path.length).toBeLessThanOrEqual(2);
  });

  it('graph_prox ranks 1-hop neighbours above 2-hop; tombstones never appear (AC2)', async () => {
    const userId = await makeUser();
    const { a, b, c } = await seedCoreGraph(userId);

    const hits = await memoryRepository.searchByGraph(userId, ['xavier'], { depth: 2 }, 10);
    const score = new Map(hits.map((h) => [h.memory.id, h.score]));

    // A and B are 1-hop (mention Xavier) → 0.5; C is 2-hop (via B→Yara) → 0.333.
    expect(score.get(a)).toBeCloseTo(0.5, 5);
    expect(score.get(b)).toBeCloseTo(0.5, 5);
    expect(score.get(c)).toBeCloseTo(1 / 3, 5);
    // 1-hop strictly outranks 2-hop.
    expect(score.get(a)!).toBeGreaterThan(score.get(c)!);
    // Results are ordered nearest-first.
    const scores = hits.map((h) => h.score);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));

    // Tombstone B (a 1-hop node ON the path to C): it must vanish, AND C — only
    // reachable THROUGH B — must no longer be reached at 2 hops via the dead node.
    await memoryRepository.tombstone(userId, b);
    const afterTs = await memoryRepository.searchByGraph(userId, ['xavier'], { depth: 2 }, 10);
    const afterIds = afterTs.map((h) => h.memory.id);
    expect(afterIds).not.toContain(b); // tombstone never surfaces
    expect(afterIds).toContain(a); // A still a 1-hop neighbour
    expect(afterIds).not.toContain(c); // C was only reachable via the tombstoned B
  });

  it('depth cap limits the walk — depth 1 excludes 2-hop neighbours', async () => {
    const userId = await makeUser();
    const { a, b, c } = await seedCoreGraph(userId);

    const depth1 = await memoryRepository.searchByGraph(userId, ['xavier'], { depth: 1 }, 10);
    const ids = depth1.map((h) => h.memory.id);
    expect(ids).toContain(a);
    expect(ids).toContain(b);
    expect(ids).not.toContain(c); // 2-hop, excluded by the depth-1 cap
  });

  it('entity nodes dedup by normalized name; re-indexing a capture is idempotent (AC3)', async () => {
    const userId = await makeUser();

    // Two memories mention the SAME entity under different surface casings that
    // slug to the same normalized name — they must share ONE node.
    const m1 = await seedMemory(userId, 'about Priya', [ent('Priya')]);
    await seedMemory(userId, 'also about priya', [ent('priya')]);

    const nodeCount = async (): Promise<number> =>
      Number((await sql`SELECT count(*)::int AS n FROM entities WHERE user_id = ${userId}`)[0]!.n);
    const edgeCount = async (): Promise<number> =>
      Number(
        (await sql`SELECT count(*)::int AS n FROM memory_entities WHERE user_id = ${userId}`)[0]!.n,
      );

    // One canonical "priya" node despite two mentions + two casings; two edges.
    expect(await nodeCount()).toBe(1);
    expect(await edgeCount()).toBe(2);

    // Re-run the fan-out for m1 with the SAME entity set (a re-encode): counts stay
    // stable — no duplicate node, no duplicate edge (idempotent).
    await memoryRepository.syncEntityGraph(userId, m1, [ent('Priya')]);
    expect(await nodeCount()).toBe(1);
    expect(await edgeCount()).toBe(2);

    // Re-encode m1 with a CHANGED set (adds Blue Bottle, keeps Priya): the stale
    // edge set is replaced — m1 now has 2 edges (priya + blue-bottle), a new node
    // exists, and priya is still a single shared node.
    await memoryRepository.syncEntityGraph(userId, m1, [ent('Priya'), ent('Blue Bottle')]);
    expect(await nodeCount()).toBe(2); // priya + blue-bottle
    const m1Edges = Number(
      (await sql`SELECT count(*)::int AS n FROM memory_entities WHERE memory_id = ${m1}`)[0]!.n,
    );
    expect(m1Edges).toBe(2);
  });

  it('a privacy-fenced empty entity set syncs no edges and clears prior ones', async () => {
    const userId = await makeUser();
    const m = await seedMemory(userId, 'about Xavier', [ent('Xavier')]);
    let edges = Number(
      (await sql`SELECT count(*)::int AS n FROM memory_entities WHERE memory_id = ${m}`)[0]!.n,
    );
    expect(edges).toBe(1);

    // Re-sync with [] (e.g. extraction fenced by #112): edges cleared, no error.
    await memoryRepository.syncEntityGraph(userId, m, []);
    edges = Number(
      (await sql`SELECT count(*)::int AS n FROM memory_entities WHERE memory_id = ${m}`)[0]!.n,
    );
    expect(edges).toBe(0);
  });

  it('the walk is owner-scoped — another user\'s same-named entity is never traversed (#110)', async () => {
    const userA = await makeUser();
    const userB = await makeUser();

    // Both users have a memory mentioning "Xavier" — but they are DISTINCT nodes.
    const aMem = await seedMemory(userA, 'A: Xavier', [ent('Xavier')]);
    const bMem = await seedMemory(userB, 'B: Xavier', [ent('Xavier')]);

    // Distinct nodes: two entity rows for "xavier", one per user.
    const xavierNodes = Number(
      (await sql`SELECT count(*)::int AS n FROM entities WHERE normalized_name = 'xavier'`)[0]!.n,
    );
    expect(xavierNodes).toBe(2);

    // A's walk returns only A's memory; B's memory is never crossed into.
    const hitsA = await memoryRepository.searchByGraph(userA, ['xavier'], { depth: 2 }, 10);
    const idsA = hitsA.map((h) => h.memory.id);
    expect(idsA).toContain(aMem);
    expect(idsA).not.toContain(bMem);
  });

  it('unencoded (pending) memories are excluded from the walk — matches the other doorways', async () => {
    const userId = await makeUser();
    // A is encoded; P shares Xavier but is still `pending` (no settled content).
    const a = await seedMemory(userId, 'A: Xavier', [ent('Xavier')]);
    const p = await seedMemory(userId, 'P: Xavier', [ent('Xavier')], { encodeState: 'pending' });

    const hits = await memoryRepository.searchByGraph(userId, ['xavier'], { depth: 2 }, 10);
    const ids = hits.map((h) => h.memory.id);
    expect(ids).toContain(a);
    expect(ids).not.toContain(p);
  });

  it('returns the linked set on the #59 seed corpus — the "Priya" cluster (AC4)', async () => {
    const userId = await makeUser();
    // Persist the #59 corpus and fan each memory out into the graph.
    const corpus = buildSeedMemories(userId).map((m) => ({ ...m, id: randomUUID() }));
    for (const m of corpus) {
      await memoryRepository.insert(m, randomUUID());
      await memoryRepository.syncEntityGraph(userId, m.id, m.entities);
    }

    // Every corpus memory whose entities include the "priya" node is the linked
    // set a "priya" seed should return within 1–2 hops.
    const priyaLinked = corpus.filter((m) => m.entities.some((e) => e.key === 'priya'));
    expect(priyaLinked.length).toBeGreaterThan(1); // the persona threads through several

    const hits = await memoryRepository.searchByGraph(userId, ['priya'], { depth: 2 }, 100);
    const hitIds = new Set(hits.map((h) => h.memory.id));
    // The direct "priya" mentions are all reachable (they are hop-1 neighbours).
    for (const m of priyaLinked) expect(hitIds.has(m.id)).toBe(true);
    // All direct mentions score 0.5 (1-hop).
    for (const h of hits.filter((x) => priyaLinked.some((m) => m.id === x.memory.id))) {
      expect(h.score).toBeCloseTo(0.5, 5);
    }
  });
});
