import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Encoder extraction stage — entities[] + tags[] (#98).
 *
 * Drives the encode work IN-PROCESS via the exported `runEncode` so the test can
 * assert what the extraction stage persisted, end to end through the DB. All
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

describe.skipIf(!dbReachable)('encoder extraction stage (#98)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let runEncode: typeof import('../src/modules/memory/encode-queue.js')['runEncode'];
  // The owner all seeded memories belong to — threaded into the owner-scoped
  // repository reads (#110) and the encode worker's row read.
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
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Extract User', 'x')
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

  const AC_TEXT = 'Met Priya at Blue Bottle on Friday';

  it('AC1: encode persists Priya(person)/Blue Bottle(place)/Friday(time) entities + tags', async () => {
    const id = await seedMemory(AC_TEXT);
    await runEncode(id, owner);

    const mem = await memoryRepository.findById(owner, id);
    expect(mem?.encodeState).toBe('encoded');

    const entities = mem?.entities ?? [];
    // Structured objects, not bare strings.
    for (const e of entities) {
      expect(e).toMatchObject({
        key: expect.any(String),
        text: expect.any(String),
        role: expect.any(String),
        resolved: expect.any(Boolean),
      });
    }

    const byText = (t: string) => entities.find((e) => e.text === t);
    expect(byText('Priya')?.role).toBe('person');
    expect(byText('Blue Bottle')?.role).toBe('place');
    expect(byText('Friday')?.role).toBe('time');

    expect((mem?.tags ?? []).length).toBeGreaterThan(0);
  });

  it('stability: re-encoding the same text persists identical entities + tags', async () => {
    const id = await seedMemory(AC_TEXT);
    await runEncode(id, owner);
    const first = await memoryRepository.findById(owner, id);

    await runEncode(id, owner);
    const second = await memoryRepository.findById(owner, id);

    expect(second?.entities).toEqual(first?.entities);
    expect(second?.tags).toEqual(first?.tags);
  });
});
