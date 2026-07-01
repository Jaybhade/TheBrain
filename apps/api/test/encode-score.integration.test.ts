import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Encoder scoring stage — derived salience + confidence (#99).
 *
 * Drives the encode work IN-PROCESS via the exported `runEncode` so the test can
 * assert what the scoring stage persisted, end to end through the DB. All
 * providers are the deterministic fakes (vitest.config / global-setup pin them)
 * — fully hermetic, no network. The Vitest globalSetup created the `*_test` DB +
 * ran migrations; when DATABASE_URL is unset/unreachable the suite skips so
 * `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('encoder scoring stage (#99)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let runEncode: typeof import('../src/modules/memory/encode-queue.js')['runEncode'];
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const queueMod = await import('../src/modules/memory/encode-queue.js');
    sql = clientMod.sql;
    memoryRepository = repoMod.memoryRepository;
    runEncode = queueMod.runEncode;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Score User', 'x')
    `;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Insert a minimal active, pending memory with the capture-time 0.6/0.7 stubs. */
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
      tier: 'cool',
      // The capture-time stubs the encoder must overwrite.
      salience: 0.6,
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

  // Clearly important/clear vs trivial/ambiguous.
  const IMPORTANT =
    'IMPORTANT: must remember Priya is allergic to peanuts — critical for the trip on Friday!';
  const TRIVIAL = 'ok';

  it('criterion 1+3: two captures of differing importance get measurably different salience (neither stuck at 0.6)', async () => {
    const importantId = await seedMemory(IMPORTANT);
    const trivialId = await seedMemory(TRIVIAL);

    await runEncode(importantId, owner);
    await runEncode(trivialId, owner);

    const important = await memoryRepository.findById(owner, importantId);
    const trivial = await memoryRepository.findById(owner, trivialId);

    expect(important?.encodeState).toBe('encoded');
    expect(trivial?.encodeState).toBe('encoded');

    // The encoder overwrote the capture-time stub on both.
    expect(important?.salience).not.toBe(0.6);
    expect(trivial?.salience).not.toBe(0.6);
    // And the important capture is measurably more salient than the trivial one.
    expect(important!.salience).toBeGreaterThan(trivial!.salience);
  });

  it('criterion 2+3: the ambiguous capture scores lower confidence (neither stuck at 0.7)', async () => {
    const importantId = await seedMemory(IMPORTANT);
    const trivialId = await seedMemory(TRIVIAL);

    await runEncode(importantId, owner);
    await runEncode(trivialId, owner);

    const important = await memoryRepository.findById(owner, importantId);
    const trivial = await memoryRepository.findById(owner, trivialId);

    expect(important?.confidence).not.toBe(0.7);
    expect(trivial?.confidence).not.toBe(0.7);
    expect(trivial!.confidence).toBeLessThan(important!.confidence);
  });

  it('recomputes heat from the derived salience and resolves a suggested TTL onto ttlAt', async () => {
    const importantId = await seedMemory(IMPORTANT);
    const trivialId = await seedMemory(TRIVIAL);

    await runEncode(importantId, owner);
    await runEncode(trivialId, owner);

    const important = await memoryRepository.findById(owner, importantId);
    const trivial = await memoryRepository.findById(owner, trivialId);

    // Heat tracks salience (§06/#78): the more salient memory is hotter.
    expect(important!.heat).toBeGreaterThan(trivial!.heat);
    // A trivial memory gets a finite forgetting horizon; the important one is kept.
    expect(trivial?.ttlAt).not.toBeNull();
    expect(important?.ttlAt).toBeNull();
  });

  it('stability: re-encoding the same capture persists identical salience + confidence', async () => {
    const id = await seedMemory(IMPORTANT);
    await runEncode(id, owner);
    const first = await memoryRepository.findById(owner, id);

    await runEncode(id, owner);
    const second = await memoryRepository.findById(owner, id);

    expect(second?.salience).toBe(first?.salience);
    expect(second?.confidence).toBe(first?.confidence);
  });
});
