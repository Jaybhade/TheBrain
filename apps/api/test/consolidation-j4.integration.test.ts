import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_EDGE_WEIGHT,
  EDGE_DECAY_AFTER_NIGHTS,
  EDGE_DECAY_FACTOR,
  EDGE_PRUNE_FLOOR,
  HEBBIAN_INCREMENT,
} from '@thebrain/core';

/**
 * J4 Hebbian link strengthening + edge decay/prune — DB-backed behaviour (#260,
 * ADR-0008 §08.8). Proves, over a simulated night with a real co-activation log
 * (#259) and real `memory_entities` edges:
 *   - co-recalled pairs' SHARED-entity edges gain weight (bounded, capped),
 *   - edges untouched past the decay window decay multiplicatively,
 *   - edges below the prune floor are hard-deleted (with a logged count),
 *   - a re-run is idempotent (no double-strengthen — the resume/idempotency AC),
 *   - the graph walk orders neighbours by edge weight.
 * DB-gated like the other integration suites; skips when DATABASE_URL is
 * unset/unreachable so `pnpm test` stays green. `now` is frozen (invariant §2.6).
 */

const databaseUrl = process.env.DATABASE_URL;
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

const MS_PER_NIGHT = 24 * 60 * 60 * 1000;

describe.skipIf(!dbReachable)('J4 Hebbian strengthening + decay/prune (#260)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ4: typeof import('../src/modules/memory/consolidation/j4.js')['runJ4'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let owner: string;
  const NOW = new Date('2026-07-07T03:00:00.000Z');

  beforeEach(async () => {
    sql = (await import('../src/db/client.js')).sql;
    runJ4 = (await import('../src/modules/memory/consolidation/j4.js')).runJ4;
    memoryRepository = (await import('../src/modules/memory/memory.repository.js')).memoryRepository;
    await sql`TRUNCATE TABLE recall_coactivation, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${owner}, ${`u-${owner}@test.local`}, 'J4 User', 'x')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Seed an active/encoded memory with the given id + text. */
  async function seedMemory(id: string, text: string): Promise<void> {
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, created_at)
      VALUES (${id}, ${owner}, 'semantic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', 0.5, 0.8, now())`;
  }

  /** Upsert an entity node and return its id. */
  async function seedEntity(name: string): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO entities (id, user_id, normalized_name, display_name, role)
      VALUES (${id}, ${owner}, ${name}, ${name}, 'thing')`;
    return id;
  }

  /** Create a memory↔entity edge with an explicit weight + last-touched instant. */
  async function seedEdge(memoryId: string, entityId: string, weight: number, updatedAt: Date): Promise<void> {
    await sql`
      INSERT INTO memory_entities (memory_id, entity_id, user_id, weight, weight_updated_at)
      VALUES (${memoryId}, ${entityId}, ${owner}, ${weight}, ${updatedAt.toISOString()})`;
  }

  /** Log a co-activation of the given memory ids this night. */
  async function seedCoactivation(memoryIds: string[], askedAt: Date): Promise<void> {
    await memoryRepository.recordCoactivation(owner, { memoryIds, askedAt });
  }

  async function edgeWeight(memoryId: string, entityId: string): Promise<number | null> {
    const rows = await sql<{ weight: number }[]>`
      SELECT weight FROM memory_entities WHERE memory_id = ${memoryId} AND entity_id = ${entityId} AND user_id = ${owner}`;
    return rows.length ? Number(rows[0]!.weight) : null;
  }

  it('AC1: strengthens co-recalled pairs, decays untouched edges, prunes sub-floor (logged count)', async () => {
    // Two memories co-recalled tonight, both linked to a SHARED entity "priya" and
    // each to a private entity of its own. The shared-entity edges (the associative
    // hub) should strengthen; the private edges should NOT (only one memory cites them).
    const mA = randomUUID();
    const mB = randomUUID();
    await seedMemory(mA, 'Priya is allergic to peanuts');
    await seedMemory(mB, "Priya's birthday is in March");
    const shared = await seedEntity('priya');
    const onlyA = await seedEntity('peanuts');
    const onlyB = await seedEntity('march');

    // Edges created a few nights ago (older than the 24h co-activation window's
    // lower bound, so eligible to strengthen; still well within the decay window).
    const fresh = new Date(NOW.getTime() - 3 * MS_PER_NIGHT);
    await seedEdge(mA, shared, DEFAULT_EDGE_WEIGHT, fresh);
    await seedEdge(mB, shared, DEFAULT_EDGE_WEIGHT, fresh);
    await seedEdge(mA, onlyA, DEFAULT_EDGE_WEIGHT, fresh);
    await seedEdge(mB, onlyB, DEFAULT_EDGE_WEIGHT, fresh);

    // A stale edge (untouched past the decay window) on a THIRD memory that will
    // decay this night; give it a low weight so decay pushes it below the floor → pruned.
    const mC = randomUUID();
    await seedMemory(mC, 'an old unrelated note');
    const staleEntity = await seedEntity('stale-topic');
    const stale = new Date(NOW.getTime() - (EDGE_DECAY_AFTER_NIGHTS + 1) * MS_PER_NIGHT);
    // 0.22 * 0.9 = 0.198 < floor (0.2) → decays then prunes.
    await seedEdge(mC, staleEntity, 0.22, stale);

    await seedCoactivation([mA, mB], new Date(NOW.getTime() - 2 * 60 * 60 * 1000));

    const result = await runJ4({ userId: owner, now: NOW });

    // Strengthen: exactly the two SHARED-entity edges (mA↔priya, mB↔priya).
    expect(result.edgesStrengthened).toBe(2);
    expect(await edgeWeight(mA, shared)).toBeCloseTo(DEFAULT_EDGE_WEIGHT + HEBBIAN_INCREMENT, 5);
    expect(await edgeWeight(mB, shared)).toBeCloseTo(DEFAULT_EDGE_WEIGHT + HEBBIAN_INCREMENT, 5);
    // The private edges (only one memory cites them) are untouched (not shared, not stale).
    expect(await edgeWeight(mA, onlyA)).toBeCloseTo(DEFAULT_EDGE_WEIGHT, 5);
    expect(await edgeWeight(mB, onlyB)).toBeCloseTo(DEFAULT_EDGE_WEIGHT, 5);

    // Decay: the stale edge cooled (0.22 → 0.198).
    expect(result.edgesDecayed).toBe(1);
    // Prune: the decayed stale edge fell below the floor and was hard-deleted (logged).
    expect(result.edgesPruned).toBe(1);
    expect(await edgeWeight(mC, staleEntity)).toBeNull();
    expect(0.22 * EDGE_DECAY_FACTOR).toBeLessThan(EDGE_PRUNE_FLOOR); // guards the fixture's intent
  });

  it('AC2: idempotent — a second J4 in the same night does not double-strengthen', async () => {
    const mA = randomUUID();
    const mB = randomUUID();
    await seedMemory(mA, 'Priya is allergic to peanuts');
    await seedMemory(mB, "Priya's birthday is in March");
    const shared = await seedEntity('priya');
    // Edges older than the 24h co-activation window's lower bound (eligible to strengthen).
    const fresh = new Date(NOW.getTime() - 3 * MS_PER_NIGHT);
    await seedEdge(mA, shared, DEFAULT_EDGE_WEIGHT, fresh);
    await seedEdge(mB, shared, DEFAULT_EDGE_WEIGHT, fresh);
    await seedCoactivation([mA, mB], new Date(NOW.getTime() - 2 * 60 * 60 * 1000));

    const first = await runJ4({ userId: owner, now: NOW });
    expect(first.edgesStrengthened).toBe(2);
    const afterFirst = await edgeWeight(mA, shared);

    // Re-run (simulates a resume-after-crash re-run of J4 for the same night).
    const second = await runJ4({ userId: owner, now: NOW });
    expect(second.edgesStrengthened).toBe(0); // already reinforced this night — no double bump
    expect(await edgeWeight(mA, shared)).toBeCloseTo(afterFirst!, 5);
    expect(afterFirst).toBeCloseTo(DEFAULT_EDGE_WEIGHT + HEBBIAN_INCREMENT, 5);
  });

  it('AC3: the graph walk orders neighbours by edge weight', async () => {
    // Two memories linked to the same seed entity, one via a HEAVY edge and one via
    // a LIGHT edge. searchByGraph (same hop for both) should rank the heavy one first.
    const heavy = randomUUID();
    const light = randomUUID();
    await seedMemory(heavy, 'strongly associated memory');
    await seedMemory(light, 'weakly associated memory');
    const seed = await seedEntity('hub');
    const fresh = new Date(NOW.getTime() - 1 * MS_PER_NIGHT);
    await seedEdge(heavy, seed, 0.9, fresh);
    await seedEdge(light, seed, 0.3, fresh);

    const hits = await memoryRepository.searchByGraph(owner, ['hub'], { depth: 1 }, 10);
    const ids = hits.map((h) => h.memory.id);
    expect(ids).toContain(heavy);
    expect(ids).toContain(light);
    // Heavier edge ranks first among same-hop neighbours (AC3).
    expect(ids.indexOf(heavy)).toBeLessThan(ids.indexOf(light));
  });

  it('runs cleanly with no co-activation and no stale edges (all zero)', async () => {
    const result = await runJ4({ userId: owner, now: NOW });
    expect(result).toEqual({ pairsExamined: 0, edgesStrengthened: 0, edgesDecayed: 0, edgesPruned: 0 });
  });
});
