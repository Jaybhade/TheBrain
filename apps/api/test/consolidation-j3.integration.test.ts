import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * J3 decay/re-tier — DB-backed behaviour (#200, ADR-0008 §08). Proves J3 re-embeds
 * the night's J1 outputs (which are created WITHOUT an embedding) through the
 * content-hash cache, and that a re-run is a no-op (cache hit). The heat recompute
 * + hysteresis/dwell that J3 reuses are covered by the #132/#133 suites; J3 just
 * invokes them per user. DB-gated like the other integration suites.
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

function vec(dim: number): string {
  const parts = new Array(1024).fill('0');
  parts[dim] = '1';
  return `[${parts.join(',')}]`;
}

describe.skipIf(!dbReachable)('J3 decay/re-tier (#200)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ1: typeof import('../src/modules/memory/consolidation/j1.js')['runJ1'];
  let runJ3: typeof import('../src/modules/memory/consolidation/j3.js')['runJ3'];
  let owner: string;
  const NOW = new Date();

  beforeEach(async () => {
    sql = (await import('../src/db/client.js')).sql;
    runJ1 = (await import('../src/modules/memory/consolidation/j1.js')).runJ1;
    runJ3 = (await import('../src/modules/memory/consolidation/j3.js')).runJ3;
    await sql`TRUNCATE TABLE topic_feedback, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${owner}, ${`u-${owner}@test.local`}, 'J3 User', 'x')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function seedFragment(text: string, minsAgo: number): Promise<void> {
    const createdAt = new Date(NOW.getTime() - minsAgo * 60_000);
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, embedding, created_at)
      VALUES (${randomUUID()}, ${owner}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', 0.5, 0.8, ${JSON.stringify([{ key: 'mom', text: 'mom', role: 'thing', resolved: false }])},
        ${JSON.stringify(['t'])}, ${vec(0)}::vector, ${createdAt.toISOString()})
    `;
  }

  it('embeds the J1 merge output (created without an embedding); a re-run is a no-op', async () => {
    // Two same-moment fragments → J1 merges them into one object with a summary but NO embedding.
    await seedFragment('call mom', 5);
    await seedFragment('mom birthday friday', 15);
    const j1 = await runJ1({ userId: owner, now: NOW });
    expect(j1.clustersMerged).toBe(1);
    const mergedId = j1.mergedIds[0]!;

    // Precondition: the merged object has NO embedding + NO content hash yet.
    const [before] = await sql<{ has_embedding: boolean; content_hash: string | null }[]>`
      SELECT embedding IS NOT NULL AS has_embedding, content_hash FROM memories WHERE id = ${mergedId}`;
    expect(before!.has_embedding).toBe(false);
    expect(before!.content_hash).toBeNull();

    // AC: J3 re-embeds the changed object.
    const first = await runJ3({ userId: owner, now: NOW });
    expect(first.reEmbedded).toBe(1);

    const [after] = await sql<{ has_embedding: boolean; content_hash: string | null }[]>`
      SELECT embedding IS NOT NULL AS has_embedding, content_hash FROM memories WHERE id = ${mergedId}`;
    expect(after!.has_embedding).toBe(true);
    expect(after!.content_hash).not.toBeNull();

    // AC: idempotency — a second J3 sees the summary already embedded and skips it.
    const second = await runJ3({ userId: owner, now: NOW });
    expect(second.reEmbedded).toBe(0);
    expect(second.skipped).toBe(1);
  });

  it('runs cleanly when there was no J1/J2 activity (nothing to re-embed)', async () => {
    const result = await runJ3({ userId: owner, now: NOW });
    expect(result.reEmbedded).toBe(0);
    expect(result.skipped).toBe(0);
  });
});
