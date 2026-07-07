import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';

/**
 * Recall co-activation log (§08.8, #259) — every answered ask records the
 * memory ids that GROUNDED the answer (the post-citation-verifier ids, not the
 * raw shortlist), giving J4 (#260) its Hebbian training signal.
 *
 * The write is fire-and-forget off the response path, so these tests call
 * `ask()` and then POLL the `recall_coactivation` table (the answer returns
 * before the logging insert lands). Memories are SEEDED via the repository with
 * an EXPLICIT shared embedding vector so retrieval is deterministic and
 * independent of the async encode worker (two rows with the same vector both
 * match the query and both get cited by the fake answerer).
 *
 * Gated on a reachable Postgres: when DATABASE_URL is unset/unreachable the
 * whole suite skips so `pnpm test` stays green. The Vitest globalSetup created
 * the `*_test` DB and applied migrations (including 0022's recall_coactivation).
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

interface CoactivationRow {
  id: string;
  user_id: string;
  trace_id: string | null;
  memory_ids: string[];
  asked_at: Date;
}

describe.skipIf(!dbReachable)('recall co-activation log (§08.8, #259)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryService: typeof import('../src/modules/memory/memory.service.js')['memoryService'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let getEmbeddingProvider: typeof import('../src/modules/memory/embedding/index.js')['getEmbeddingProvider'];
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const serviceMod = await import('../src/modules/memory/memory.service.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const embedMod = await import('../src/modules/memory/embedding/index.js');
    sql = clientMod.sql;
    memoryService = serviceMod.memoryService;
    memoryRepository = repoMod.memoryRepository;
    getEmbeddingProvider = embedMod.getEmbeddingProvider;
    await sql`TRUNCATE TABLE recall_coactivation, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Coactivation User', 'x')`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** A minimal encoded, active memory (semantic) with the given text. */
  function makeMemory(userId: string, text: string): Memory {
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
      summary: text,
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
    };
  }

  /**
   * Seed `text` as an active memory whose embedding is set EXPLICITLY to
   * `vector`. Setting the vector directly (rather than via the async encode
   * worker) keeps retrieval deterministic and lets two distinct rows share the
   * same vector — so both match a query and both get cited.
   */
  async function seedWithVector(userId: string, text: string, vector: number[]): Promise<string> {
    const m = makeMemory(userId, text);
    await memoryRepository.insert(m, randomUUID());
    await memoryRepository.setEmbedding(m.id, vector);
    return m.id;
  }

  /** Poll the co-activation log for this user (the write is fire-and-forget). */
  async function waitForCoactivationRows(userId: string): Promise<CoactivationRow[]> {
    const deadline = Date.now() + 5000;
    let rows: CoactivationRow[] = [];
    while (Date.now() < deadline) {
      rows = await sql<CoactivationRow[]>`
        SELECT id, user_id, trace_id, memory_ids, asked_at
        FROM recall_coactivation WHERE user_id = ${userId}`;
      if (rows.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return rows;
  }

  it('AC1: an ask citing ≥2 memories writes one owner-scoped row with exactly those ids', async () => {
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);

    // Two DISTINCT rows (distinct ids) that share BOTH the query text and its
    // embedding vector → identical similarity + identical rerank score, so both
    // clear the relative evidence floor and both get grounded/cited by the fake
    // answerer. (Seeding the vector directly bypasses the encode-cache that would
    // otherwise skip re-embedding the duplicate text.)
    const idA = await seedWithVector(owner, query, queryVec!);
    const idB = await seedWithVector(owner, query, queryVec!);

    const res = await memoryService.ask(owner, { query, limit: 8 });
    const citedIds = res.citations.map((c) => c.memory.id);
    // Precondition for a co-activation: the answer grounded in ≥2 memories.
    expect(citedIds).toContain(idA);
    expect(citedIds).toContain(idB);
    expect(citedIds.length).toBeGreaterThanOrEqual(2);

    const rows = await waitForCoactivationRows(owner);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    // Owner-scoped (invariant §2.1).
    expect(row.user_id).toBe(owner);
    // Records exactly the CITED ids (post-verifier), not the raw shortlist.
    expect([...row.memory_ids].sort()).toEqual([...citedIds].sort());
    // No tracing plumbing yet → trace_id is null.
    expect(row.trace_id).toBeNull();
  });

  it('AC2: a zero-citation ask (nothing matches) writes nothing', async () => {
    // A memory that will NOT match the unrelated query (its own distinct vector).
    const [runbookVec] = await getEmbeddingProvider().embed(['The deploy runbook lives in the wiki']);
    await seedWithVector(owner, 'The deploy runbook lives in the wiki', runbookVec!);

    // An unrelated query lands below the miss band → no citations, no answer LLM.
    const res = await memoryService.ask(owner, {
      query: 'what is the airspeed velocity of an unladen swallow',
      limit: 8,
    });
    expect(res.citations).toEqual([]);

    // Give any (erroneous) fire-and-forget write a chance to land, then assert none.
    await new Promise((r) => setTimeout(r, 300));
    const rows = await sql<CoactivationRow[]>`
      SELECT id FROM recall_coactivation WHERE user_id = ${owner}`;
    expect(rows).toHaveLength(0);
  });

  it('AC3: a single-citation ask co-activates with nothing → writes no row', async () => {
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);
    const [otherVec] = await getEmbeddingProvider().embed(['The deploy runbook lives in the wiki']);

    // Exactly one memory matches the query → one citation → not a co-activation.
    const matchId = await seedWithVector(owner, 'Priya has a peanut allergy', queryVec!);
    await seedWithVector(owner, 'The deploy runbook lives in the wiki', otherVec!);

    const res = await memoryService.ask(owner, { query, limit: 8 });
    const citedIds = res.citations.map((c) => c.memory.id);
    expect(citedIds).toEqual([matchId]);

    await new Promise((r) => setTimeout(r, 300));
    const rows = await sql<CoactivationRow[]>`
      SELECT id FROM recall_coactivation WHERE user_id = ${owner}`;
    expect(rows).toHaveLength(0);
  });

  it('AC4: the purge job TTLs co-activation rows past the retention window (frozen now)', async () => {
    const { runPurge } = await import('../src/modules/memory/purge-queue.js');

    // Two rows relative to the DB clock: one asked 40 days ago (past a 30-day
    // window), one asked 1 day ago (fresh). Only the old one may be swept. Times
    // are set via `now() - interval` so there's no Date-param serialization edge.
    const oldId = randomUUID();
    const freshId = randomUUID();
    const pairA = `{${randomUUID()},${randomUUID()}}`;
    const pairB = `{${randomUUID()},${randomUUID()}}`;
    await sql`
      INSERT INTO recall_coactivation (id, user_id, memory_ids, asked_at)
      VALUES (${oldId}, ${owner}, ${pairA}::uuid[], now() - interval '40 days')`;
    await sql`
      INSERT INTO recall_coactivation (id, user_id, memory_ids, asked_at)
      VALUES (${freshId}, ${owner}, ${pairB}::uuid[], now() - interval '1 day')`;

    // Purge with the current instant and a 30-day retention window.
    const summary = await runPurge({ now: new Date(), retentionDays: 30 });
    expect(summary.purgedCoactivationCount).toBe(1);

    const remaining = await sql<{ id: string }[]>`
      SELECT id FROM recall_coactivation WHERE user_id = ${owner}`;
    expect(remaining.map((r) => r.id)).toEqual([freshId]);
  });
});
