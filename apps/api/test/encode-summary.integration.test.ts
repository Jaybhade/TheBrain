import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Encoder summarize stage + re-embed off the summary (#97).
 *
 * Drives the encode work IN-PROCESS via the exported `runEncode` (rather than
 * the shared pg-boss worker) so the test can spy on the embedding provider and
 * assert the no-re-embed cache hit deterministically. All providers are the
 * deterministic fakes (vitest.config / global-setup pin them) — fully hermetic,
 * no network. The Vitest globalSetup created the `*_test` DB + ran migrations
 * (including 0006 content_hash); when DATABASE_URL is unset/unreachable the
 * suite skips so `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('encoder summarize stage (#97)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let runEncode: typeof import('../src/modules/memory/encode-queue.js')['runEncode'];
  let getEmbeddingProvider: typeof import('../src/modules/memory/embedding/index.js')['getEmbeddingProvider'];
  // The owner all seeded memories belong to — threaded into the owner-scoped
  // repository reads (#110) and the encode worker's row read.
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const queueMod = await import('../src/modules/memory/encode-queue.js');
    const embedMod = await import('../src/modules/memory/embedding/index.js');
    sql = clientMod.sql;
    memoryRepository = repoMod.memoryRepository;
    runEncode = queueMod.runEncode;
    getEmbeddingProvider = embedMod.getEmbeddingProvider;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Encode User', 'x')
    `;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Insert a minimal active, pending memory directly (bypasses the HTTP path). */
  async function seedMemory(text: string): Promise<string> {
    const now = new Date().toISOString();
    const id = randomUUID();
    await memoryRepository.insert({
      id,
      userId: owner,
      type: 'episodic',
      status: 'active',
      encodeState: 'pending',
      source: 'text',
      rawText: text,
      text,
      summary: null,
      heat: 0.5,
      tier: 'working',
      salience: 0.5,
      confidence: 0.7,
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
    });
    return id;
  }

  const MULTI =
    'I met Priya at the cafe this morning. She told me she is allergic to peanuts. ' +
    'We agreed to meet again next Friday to plan the trip.';

  it('AC1: a multi-sentence capture stores a non-empty summary shorter than the source', async () => {
    const id = await seedMemory(MULTI);
    await runEncode(id, owner);

    const mem = await memoryRepository.findById(owner, id);
    expect(mem?.encodeState).toBe('encoded');
    expect(mem?.summary).toBeTruthy();
    expect((mem?.summary ?? '').length).toBeLessThan(MULTI.length);
  });

  it('AC2: re-encoding an unchanged capture does NOT re-embed (content-hash cache hit)', async () => {
    const id = await seedMemory(MULTI);

    // First encode: no stored hash → MUST embed exactly once.
    const spy = vi.spyOn(getEmbeddingProvider(), 'embed');
    await runEncode(id, owner);
    expect(spy).toHaveBeenCalledTimes(1);
    const vectorAfterFirst = await memoryRepository.getEmbedding(owner, id);
    expect(vectorAfterFirst).not.toBeNull();

    // Second encode on the UNCHANGED row: same deterministic summary → same
    // sha256 → the content-hash short-circuit is taken, so embed is NOT called
    // again (cache hit). The stored vector is left intact.
    spy.mockClear();
    await runEncode(id, owner);
    expect(spy).not.toHaveBeenCalled();

    const vectorAfterSecond = await memoryRepository.getEmbedding(owner, id);
    expect(vectorAfterSecond).toEqual(vectorAfterFirst);
  });

  it('AC3: encode bumps version and appends a provenance.history entry with cause "summarize"', async () => {
    const id = await seedMemory(MULTI);
    const before = await memoryRepository.findById(owner, id);
    expect(before?.version).toBe(1);

    await runEncode(id, owner);

    const after = await memoryRepository.findById(owner, id);
    // Encode appends at least the summarize entry (#97); the #96 type-classifier
    // stage may append a second entry when it changes the type — so assert the
    // version bumped PAST the capture version and find the summarize entry by its
    // cause rather than assuming it is last.
    expect(after!.version).toBeGreaterThan(1);
    const history = after?.provenance.history ?? [];
    const summarizeEntry = history.find((h) => h.cause === 'summarize');
    expect(summarizeEntry).toBeDefined();
    // The summarize entry is the FIRST bump (v = 2): summarize runs before the
    // classifier in the pipeline.
    expect(summarizeEntry?.v).toBe(2);
    expect(summarizeEntry?.summary).toBe(after?.summary);
  });

  it('re-encoding twice does not endlessly bump version churn the embedding (idempotent vector)', async () => {
    // Guard: the cache hit avoids re-embed even though version/provenance still
    // advance — vector stays byte-identical across re-runs.
    const id = await seedMemory(MULTI);
    await runEncode(id, owner);
    const v1 = await memoryRepository.getEmbedding(owner, id);
    await runEncode(id, owner);
    const v2 = await memoryRepository.getEmbedding(owner, id);
    expect(v2).toEqual(v1);
  });
});
