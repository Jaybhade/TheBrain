import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * J1 same-moment compaction — DB-backed behaviour (#198, ADR-0008 §08.5). Proves
 * the ATOMIC + REVERSIBLE merge end-to-end against the real tables: three
 * same-moment fragments collapse into one merged object (union entities, max
 * salience), the fragments are tombstoned with `superseded_by` / `merged_from`
 * back-edges, recall no longer returns them, and the graph edges point at the
 * merged object. Also asserts the ~90-min window is respected. DB-gated like the
 * other integration suites.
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

/** A 1024-dim pgvector literal: `dim`=1 hot, rest 0 (controls cosine directly). */
function vec(dim: number): string {
  const parts = new Array(1024).fill('0');
  parts[dim] = '1';
  return `[${parts.join(',')}]`;
}

describe.skipIf(!dbReachable)('J1 compaction (#198)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ1: typeof import('../src/modules/memory/consolidation/j1.js')['runJ1'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let owner: string;
  const NOW = new Date();

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    sql = clientMod.sql;
    runJ1 = (await import('../src/modules/memory/consolidation/j1.js')).runJ1;
    memoryRepository = (await import('../src/modules/memory/memory.repository.js')).memoryRepository;
    await sql`TRUNCATE TABLE topic_feedback, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${owner}, ${`u-${owner}@test.local`}, 'J1 User', 'x')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Insert an active, encoded memory with a controlled embedding + entities. */
  async function seed(text: string, embedding: string, minsAgo: number, entities: object[], salience = 0.5): Promise<string> {
    const id = randomUUID();
    const createdAt = new Date(NOW.getTime() - minsAgo * 60_000);
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, embedding, created_at)
      VALUES (${id}, ${owner}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', ${salience}, 0.8, ${JSON.stringify(entities)}, ${JSON.stringify(['t'])},
        ${embedding}::vector, ${createdAt.toISOString()})
    `;
    return id;
  }

  it('merges 3 same-moment fragments → 1 object; tombstones them with back-edges; respects the window', async () => {
    const E = (key: string) => ({ key, text: key, role: 'thing', resolved: false });
    // Three same-moment fragments: same direction (cosine 1), within ~30 min.
    const a = await seed('call mom', vec(0), 5, [E('mom')], 0.4);
    const b = await seed('mom birthday friday', vec(0), 15, [E('mom'), E('birthday')], 0.7);
    const c = await seed('buy mom flowers', vec(0), 25, [E('mom'), E('flowers')], 0.3);
    // A far-in-time twin (same direction but 5h ago) and an unrelated (orthogonal) memory.
    const farTwin = await seed('mom again later', vec(0), 5 * 60, [E('mom')], 0.5);
    const unrelated = await seed('deploy the api', vec(500), 10, [E('deploy')], 0.6);

    const result = await runJ1({ userId: owner, now: NOW });

    // AC: exactly one cluster merged, absorbing the 3 fragments.
    expect(result.clustersMerged).toBe(1);
    expect(result.fragmentsMerged).toBe(3);
    const mergedId = result.mergedIds[0]!;

    // The merged object: active, merged_from = the 3 fragments, union entities, max salience.
    const [merged] = await sql<{ status: string; merged_from: string[]; salience: number; entities: { key: string }[] }[]>`
      SELECT status, merged_from, salience, entities FROM memories WHERE id = ${mergedId}`;
    expect(merged!.status).toBe('active');
    expect([...merged!.merged_from].sort()).toEqual([a, b, c].sort());
    expect(merged!.salience).toBeCloseTo(0.7, 5); // max of 0.4/0.7/0.3
    expect(merged!.entities.map((e) => e.key).sort()).toEqual(['birthday', 'flowers', 'mom']); // union

    // AC: the 3 fragments are tombstoned + superseded_by → the merged object (reversible).
    const frags = await sql<{ id: string; status: string; superseded_by: string }[]>`
      SELECT id, status, superseded_by FROM memories WHERE id IN ${sql([a, b, c])}`;
    for (const f of frags) {
      expect(f.status).toBe('tombstoned');
      expect(f.superseded_by).toBe(mergedId);
    }

    // AC: the window is respected — the 5h-away twin and the unrelated memory are untouched.
    const [twin] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${farTwin}`;
    const [unrel] = await sql<{ status: string }[]>`SELECT status FROM memories WHERE id = ${unrelated}`;
    expect(twin!.status).toBe('active');
    expect(unrel!.status).toBe('active');

    // AC: recall never returns a superseded fragment — they're tombstoned, so the
    // active set (what the request path lists/recalls) has the merged object, not them.
    const activeRows = await sql<{ id: string }[]>`
      SELECT id FROM memories WHERE user_id = ${owner} AND status = 'active'`;
    const activeIds = activeRows.map((r) => r.id);
    expect(activeIds).toContain(mergedId);
    for (const f of [a, b, c]) expect(activeIds).not.toContain(f);

    // AC: graph edges point at the merged object — a walk seeded from "mom" returns it.
    const graphHits = await memoryRepository.searchByGraph(owner, ['mom'], { depth: 1 }, 10);
    const graphIds = graphHits.map((h) => h.memory.id);
    expect(graphIds).toContain(mergedId);
    for (const f of [a, b, c]) expect(graphIds).not.toContain(f);
  });

  it('is idempotent: a second run finds no active fragments and merges nothing', async () => {
    const E = (key: string) => ({ key, text: key, role: 'thing', resolved: false });
    await seed('call mom', vec(0), 5, [E('mom')]);
    await seed('mom birthday', vec(0), 15, [E('mom')]);
    const first = await runJ1({ userId: owner, now: NOW });
    expect(first.clustersMerged).toBe(1);
    const second = await runJ1({ userId: owner, now: NOW });
    expect(second.clustersMerged).toBe(0); // fragments already tombstoned → nothing to re-merge
  });
});
