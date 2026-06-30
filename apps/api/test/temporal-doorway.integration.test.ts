import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';
import { buildSeedMemories } from '../scripts/seed-data.js';

/**
 * Temporal doorway (#137, ADR-0004 §05.2/§05.3 + §11.4) — integration suite.
 *
 * Proves the "when did I…" doorway end-to-end against the dedicated `*_test` DB:
 * bounded `created_at` range scans, last/first-occurrence predicates, the new
 * §11.4 B-tree index path, and owner-scoping (#110). The doorway is a FILTER
 * that gates the window (δ≈0), not a scorer — so the range read returns
 * `{ memory, ts }`, no score.
 *
 * Fixture: the deterministic #59 seed corpus (`buildSeedMemories`) — its
 * memories carry KNOWN back-dated `created_at` values (relative to a FIXED
 * reference now), which is exactly what the range/occurrence assertions need.
 * We compute every expectation from that same pure corpus so the assertions
 * never hard-code a date that could drift from the fixture. The seed is NOT
 * mutated — we read it, derive expectations, and insert copies.
 *
 * Hermetic, same DB gate as the other integration suites (skips when no DB).
 */

/** Minimal shape of a Postgres `EXPLAIN (FORMAT JSON)` plan node. */
interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
}

/** Depth-first search for the first Index Scan node in an EXPLAIN plan tree. */
function findIndexScan(node: PlanNode): PlanNode | undefined {
  if (node['Node Type'] === 'Index Scan' || node['Node Type'] === 'Index Only Scan') return node;
  for (const child of node.Plans ?? []) {
    const hit = findIndexScan(child);
    if (hit) return hit;
  }
  return undefined;
}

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

describe.skipIf(!dbReachable)('temporal doorway — range + last/first-occurrence (#137)', () => {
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
      email: `temporal-${id}@test.thebrain.local`,
      displayName: 'Temporal User',
      passwordHash: 'x',
    });
    return id;
  }

  /** Persist the whole #59 seed corpus for `userId` (ids re-randomized so two
   * users can hold the corpus side by side without a unique-id clash). Returns
   * the inserted Memory list so tests can derive expectations from real rows. */
  async function seedCorpus(userId: string): Promise<Memory[]> {
    const corpus = buildSeedMemories(userId).map((m) => ({ ...m, id: randomUUID() }));
    for (const m of corpus) await memoryRepository.insert(m, randomUUID());
    return corpus;
  }

  /** ms-comparable timestamp of a Memory's createdAt. */
  const ms = (m: Memory): number => Date.parse(m.createdAt);

  it('a bounded-range query returns only in-window memories, in time order (AC1)', async () => {
    const userId = await makeUser();
    const corpus = await seedCorpus(userId);

    // Pick a window from real corpus timestamps: [10 days ago .. 2 days ago]
    // relative to the fixture's fixed reference. Compute the bounds from the
    // corpus itself so the test can't drift from the seed.
    const sorted = [...corpus].sort((a, b) => ms(a) - ms(b));
    const from = new Date(sorted[3]!.createdAt); // 4th-oldest as the lower bound
    const to = new Date(sorted[sorted.length - 4]!.createdAt); // 4th-newest as upper

    const expectedInWindow = corpus
      .filter((m) => ms(m) >= from.getTime() && ms(m) <= to.getTime())
      .sort((a, b) => ms(a) - ms(b));

    const hits = await memoryRepository.searchByTimeRange(userId, { from, to }, 100);

    // Only in-window rows (inclusive both ends).
    expect(hits.map((h) => h.memory.id).sort()).toEqual(
      expectedInWindow.map((m) => m.id).sort(),
    );
    // Boundaries are INCLUSIVE — the exact-boundary rows are present.
    expect(hits.some((h) => h.memory.createdAt === from.toISOString())).toBe(true);
    expect(hits.some((h) => h.memory.createdAt === to.toISOString())).toBe(true);
    // Ascending time order.
    const tss = hits.map((h) => Date.parse(h.ts));
    expect(tss).toEqual([...tss].sort((a, b) => a - b));
    // ts mirrors the memory's createdAt.
    for (const h of hits) expect(h.ts).toBe(h.memory.createdAt);
    // No out-of-window row leaks.
    for (const h of hits) {
      expect(Date.parse(h.ts)).toBeGreaterThanOrEqual(from.getTime());
      expect(Date.parse(h.ts)).toBeLessThanOrEqual(to.getTime());
    }
  });

  it('range query honours k and the optional topic filter', async () => {
    const userId = await makeUser();
    const corpus = await seedCorpus(userId);
    const wide = { from: new Date('2000-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') };

    // k caps the result count and keeps the earliest (ascending) slice.
    const capped = await memoryRepository.searchByTimeRange(userId, wide, 3);
    expect(capped).toHaveLength(3);

    // Topic filter: "Priya" — case-insensitive substring over text/summary.
    const priyaExpected = corpus.filter((m) =>
      `${m.text} ${m.summary ?? ''}`.toLowerCase().includes('priya'),
    );
    expect(priyaExpected.length).toBeGreaterThan(1); // the persona threads through several
    const priyaHits = await memoryRepository.searchByTimeRange(
      userId,
      { ...wide, topic: 'priya' },
      100,
    );
    expect(priyaHits.map((h) => h.memory.id).sort()).toEqual(
      priyaExpected.map((m) => m.id).sort(),
    );
  });

  it('lastOccurrence returns the single most-recent matching memory (AC2)', async () => {
    const userId = await makeUser();
    const corpus = await seedCorpus(userId);

    // Global last occurrence = the newest row in the corpus.
    const newest = [...corpus].sort((a, b) => ms(b) - ms(a))[0]!;
    const last = await memoryRepository.lastOccurrence(userId);
    expect(last?.id).toBe(newest.id);

    // Topic-scoped last occurrence: most recent memory mentioning "Priya".
    const priya = corpus.filter((m) =>
      `${m.text} ${m.summary ?? ''}`.toLowerCase().includes('priya'),
    );
    const newestPriya = [...priya].sort((a, b) => ms(b) - ms(a))[0]!;
    const lastPriya = await memoryRepository.lastOccurrence(userId, { topic: 'priya' });
    expect(lastPriya?.id).toBe(newestPriya.id);

    // No match → null.
    const none = await memoryRepository.lastOccurrence(userId, { topic: 'zzz-no-such-topic' });
    expect(none).toBeNull();
  });

  it('firstOccurrence is the ASC mirror — the single earliest match', async () => {
    const userId = await makeUser();
    const corpus = await seedCorpus(userId);

    const oldest = [...corpus].sort((a, b) => ms(a) - ms(b))[0]!;
    const first = await memoryRepository.firstOccurrence(userId);
    expect(first?.id).toBe(oldest.id);

    const priya = corpus.filter((m) =>
      `${m.text} ${m.summary ?? ''}`.toLowerCase().includes('priya'),
    );
    const oldestPriya = [...priya].sort((a, b) => ms(a) - ms(b))[0]!;
    const firstPriya = await memoryRepository.firstOccurrence(userId, { topic: 'priya' });
    expect(firstPriya?.id).toBe(oldestPriya.id);
  });

  it('range + occurrence reads are owner-scoped — never another user\'s rows (#110)', async () => {
    const userA = await makeUser();
    const userB = await makeUser();
    const corpusA = await seedCorpus(userA);
    await seedCorpus(userB); // B holds the same corpus shape under different ids

    const idsA = new Set(corpusA.map((m) => m.id));
    const wide = { from: new Date('2000-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') };

    // A's range scan returns only A's rows.
    const hitsA = await memoryRepository.searchByTimeRange(userA, wide, 1000);
    expect(hitsA.length).toBe(corpusA.length);
    for (const h of hitsA) expect(idsA.has(h.memory.id)).toBe(true);

    // A's last/first occurrence belong to A.
    const lastA = await memoryRepository.lastOccurrence(userA);
    const firstA = await memoryRepository.firstOccurrence(userA);
    expect(idsA.has(lastA!.id)).toBe(true);
    expect(idsA.has(firstA!.id)).toBe(true);
  });

  it('tombstoned rows are excluded from the temporal doorway (#111)', async () => {
    const userId = await makeUser();
    const corpus = await seedCorpus(userId);

    // Tombstone the newest row — it must drop out of both reads.
    const newest = [...corpus].sort((a, b) => ms(b) - ms(a))[0]!;
    await memoryRepository.tombstone(userId, newest.id);

    const last = await memoryRepository.lastOccurrence(userId);
    expect(last?.id).not.toBe(newest.id);

    const wide = { from: new Date('2000-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') };
    const hits = await memoryRepository.searchByTimeRange(userId, wide, 1000);
    expect(hits.some((h) => h.memory.id === newest.id)).toBe(false);
    expect(hits.length).toBe(corpus.length - 1);
  });

  it('the range query uses a new §11.4 B-tree, not a seq scan (AC3)', async () => {
    const userId = await makeUser();
    await seedCorpus(userId);

    // WHY not a naive "EXPLAIN … expect no Seq Scan": on a ~30-row seed table
    // Postgres legitimately prefers a seq scan regardless of indexes, so that
    // assertion flakes on planner COST decisions, not on whether the index
    // exists. Even with `enable_seqscan = off` the planner can satisfy the
    // user_id predicate via a *bitmap* scan on any leading-`user_id` index and
    // then Sort — so seqscan-off alone still doesn't prove the temporal B-tree
    // is the chosen path. We instead prove the index is USABLE for THIS query:
    // disable seqscan, bitmapscan AND sort, which leaves an ORDERED index scan
    // (one that satisfies `ORDER BY created_at` without a separate sort) as the
    // only viable plan — exactly the access pattern `ix_mo_user_created` /
    // `ix_mo_user_active_created` are built for. We then assert the plan picks
    // one of those two new §11.4 B-trees. This proves the index path exists and
    // supports the query (the real intent of AC3) without depending on a
    // small-table cost choice. SET LOCAL scopes the GUCs to this transaction.
    const fromIso = new Date('2026-06-01T00:00:00Z').toISOString();
    const toIso = new Date('2026-06-28T12:00:00Z').toISOString();

    const planJson = await sql.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      await tx`SET LOCAL enable_bitmapscan = off`;
      await tx`SET LOCAL enable_sort = off`;
      const rows = await tx`
        EXPLAIN (FORMAT JSON)
        SELECT * FROM memories
        WHERE user_id = ${userId}
          AND status = 'active'
          AND created_at >= ${fromIso}::timestamptz
          AND created_at <= ${toIso}::timestamptz
        ORDER BY created_at
        LIMIT 100
      `;
      return rows[0]!['QUERY PLAN'] as unknown;
    });

    // Walk the plan tree to the chosen scan node.
    const scan = findIndexScan(
      (planJson as Array<{ Plan: PlanNode }>)[0]!.Plan,
    );
    expect(scan, 'expected an ordered Index Scan, not a Seq/Bitmap/Sort plan').toBeDefined();

    // The chosen index is a `(user_id, created_at)` temporal B-tree: its
    // `Index Cond` pushes BOTH the user_id equality AND the created_at range
    // into the index (an index without created_at could only filter it in a
    // recheck). That is the §11.4 temporal index this ticket added.
    const cond = scan!['Index Cond'] ?? '';
    expect(cond).toContain('user_id');
    expect(cond).toContain('created_at');

    // The index is one of the two new temporal B-trees (#137). NOTE: the shared
    // `*_test` DB is known to accumulate functionally-IDENTICAL index twins from
    // other worktrees' migrations (e.g. an equivalent `(user_id, created_at
    // desc) where status='active'`); when two indexes are cost-equivalent the
    // planner may pick either by oid/name. We therefore accept any index whose
    // definition MATCHES one of ours — proving the temporal access path we added
    // is the one chosen — rather than asserting on a single brittle name.
    const indexName = scan!['Index Name']!;
    const def = (
      await sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'memories' AND indexname = ${indexName}`
    )[0]?.indexdef as string | undefined;
    expect(def, `no indexdef for ${indexName}`).toBeDefined();
    // Same shape as the migration: a btree leading (user_id, created_at desc).
    expect(def!.toLowerCase()).toContain('using btree');
    expect(def!).toMatch(/\(\s*user_id\s*,\s*created_at desc/i);

    // And it is genuinely an ordered index path — no seq scan in the tree.
    const planStr = JSON.stringify(planJson);
    expect(planStr).not.toContain('"Seq Scan"');
  });
});
