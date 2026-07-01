import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';

/**
 * The user-isolation invariant at the REPOSITORY layer (#110, per ADR-0003).
 *
 * The contract this guards is structural, not by-convention: every repository
 * READ takes `userId` by type and pushes it into the SQL predicate, so a
 * cross-user read is (a) impossible to *express* — calling a read without a
 * `userId` is a compile error — and (b) never *returned* — a row owned by
 * another user resolves to null even when the caller knows its id.
 *
 * Why at the repository (not just the HTTP 404 in memory-detail.integration):
 * the endpoint test proves the *service* filters today; this proves a new
 * read method physically cannot leak, because the owner predicate lives in the
 * query rather than in an `if (row.userId !== userId)` a future caller may omit.
 *
 * Hermetic: no network, no AI providers — only the dedicated `*_test` DB the
 * Vitest globalSetup created + migrated. When DATABASE_URL is unset/unreachable
 * the suite skips (same gate as the other integration suites) so `pnpm test`
 * stays green where no DB is present.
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

describe.skipIf(!dbReachable)('user-isolation invariant — repository reads (#110)', () => {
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
      email: `iso-${id}@test.thebrain.local`,
      displayName: 'Isolation User',
      passwordHash: 'x',
    });
    return id;
  }

  /** A minimal-but-valid Memory for `ownerId`, persisted via the repository. */
  async function captureFor(ownerId: string, text: string): Promise<Memory> {
    const now = new Date().toISOString();
    const memory: Memory = {
      id: randomUUID(),
      userId: ownerId,
      type: 'episodic',
      status: 'active',
      encodeState: 'pending',
      source: 'text',
      rawText: text,
      text,
      summary: null,
      heat: 0.5,
      tier: 'working',
      salience: 0.6,
      confidence: 0.7,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      rawRef: null,
      ttlAt: null,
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
    return memoryRepository.insert(memory, randomUUID());
  }

  it('findById returns the row to its owner but null across users', async () => {
    const userA = await makeUser();
    const userB = await makeUser();
    const memA = await captureFor(userA, "user A's private thought");

    // Owner can read it.
    const ownRead = await memoryRepository.findById(userA, memA.id);
    expect(ownRead?.id).toBe(memA.id);

    // User B knows the exact id, yet the read returns null — the owner
    // predicate is in the query, so the row is never handed back.
    const crossRead = await memoryRepository.findById(userB, memA.id);
    expect(crossRead).toBeNull();
  });

  it('getEmbedding is owner-scoped too — null for another user', async () => {
    const userA = await makeUser();
    const userB = await makeUser();
    const memA = await captureFor(userA, 'a memory with a vector');
    const vector = Array.from({ length: 1024 }, (_, i) => (i % 7) / 7);
    await memoryRepository.setEmbedding(memA.id, vector);

    const own = await memoryRepository.getEmbedding(userA, memA.id);
    expect(own).not.toBeNull();
    expect(own).toHaveLength(1024);

    const cross = await memoryRepository.getEmbedding(userB, memA.id);
    expect(cross).toBeNull();
  });

  it('a cross-user read cannot be expressed (type-level)', () => {
    // The structural half of the invariant is a COMPILE-time guard: if a future
    // refactor lets a read drop its `userId` predicate, `tsc` (pnpm type-check)
    // fails on the @ts-expect-error lines below ("unused directive"), not
    // silently in prod. The closure is declared so `tsc` type-checks its body
    // but is never invoked — an id-only read would (correctly) throw at the DB
    // layer, so this asserts the *type*, not the runtime behaviour.
    const idOnlyReadsMustNotTypeCheck = async () => {
      // @ts-expect-error — findById requires a userId; an id-only call must not type-check.
      await memoryRepository.findById('id-only');
      // @ts-expect-error — getEmbedding requires a userId too.
      await memoryRepository.getEmbedding('id-only');
    };
    expect(typeof idOnlyReadsMustNotTypeCheck).toBe('function');
  });
});
