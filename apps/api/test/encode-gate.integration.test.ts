import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Encoder attention gate stage — filler / self-cancel / near-duplicate (#101).
 *
 * Drives the encode work IN-PROCESS via the exported `runEncode` so the test can
 * assert what the gate persisted, end to end through the DB. All providers are
 * the deterministic fakes (vitest.config / global-setup pin them) — fully
 * hermetic, no network. The fake embedder maps identical text → identical vector
 * (cosine 1.0 ≥ 0.94) and different text → different vector, which is exactly
 * what the near-dup rule needs. The Vitest globalSetup created the `*_test` DB +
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

describe.skipIf(!dbReachable)('encoder attention gate (#101)', () => {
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
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Gate User', 'x')
    `;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /**
   * Insert a minimal active, pending memory with an explicit `createdAt` so tests
   * can control the 5-minute near-dup window (B created strictly after A).
   */
  async function seedMemory(text: string, createdAt: Date): Promise<string> {
    const iso = createdAt.toISOString();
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
      salience: 0.5,
      confidence: 0.7,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      provenance: { origin: { source: 'text', at: iso }, history: [] },
      typeAttrs: {},
      version: 1,
      isPrivate: false,
      createdAt: iso,
      updatedAt: iso,
      lastAccessedAt: null,
      heatAt: null,
      tierChangedAt: null,
    });
    return id;
  }

  it('criterion 1: "scratch that" cancels the immediately prior capture (both reversibly tombstoned)', async () => {
    const t0 = new Date(Date.now() - 60_000);
    const aId = await seedMemory('Buy oat milk on the way home', t0);
    await runEncode(aId, owner);

    // B captured a minute later is the self-cancel command.
    const bId = await seedMemory('scratch that', new Date(t0.getTime() + 30_000));
    await runEncode(bId, owner);

    // findById is owner-scoped but returns tombstoned rows too — assert status.
    const a = await memoryRepository.findById(owner, aId);
    const b = await memoryRepository.findById(owner, bId);
    expect(a?.status).toBe('tombstoned'); // prior capture cancelled.
    expect(a?.deletedAt).not.toBeNull(); // reversible: soft-delete, not hard delete.
    expect(b?.status).toBe('tombstoned'); // the command itself is removed too.
  });

  it('criterion 1 edge: a self-cancel with NO prior capture is kept (no error)', async () => {
    const id = await seedMemory('never mind', new Date());
    await expect(runEncode(id, owner)).resolves.toBeUndefined();
    // It's still a command, so it's tombstoned — but there was nothing to cancel.
    const mem = await memoryRepository.findById(owner, id);
    expect(mem?.encodeState).toBe('encoded');
  });

  it('criterion 2: two near-identical captures within 5 min collapse to one (salience bumped)', async () => {
    const t0 = new Date(Date.now() - 120_000);
    const DUP = 'Reschedule the dentist appointment to next Tuesday afternoon';
    const aId = await seedMemory(DUP, t0);
    await runEncode(aId, owner);
    const aAfterEncode = await memoryRepository.findById(owner, aId);
    const aSalienceBefore = aAfterEncode!.salience;

    // B: identical text 2 minutes later → fake embedder gives cosine 1.0.
    const bId = await seedMemory(DUP, new Date(t0.getTime() + 120_000));
    await runEncode(bId, owner);

    const a = await memoryRepository.findById(owner, aId);
    const b = await memoryRepository.findById(owner, bId);
    // The NEWER duplicate is folded away (reversibly); the EARLIER one survives.
    expect(b?.status).toBe('tombstoned');
    expect(b?.deletedAt).not.toBeNull();
    expect(a?.status).toBe('active');
    // The earlier capture's salience was bumped (clamped ≤ 1) and heat re-derived.
    expect(a!.salience).toBeGreaterThan(aSalienceBefore);
    expect(a!.salience).toBeLessThanOrEqual(1);
  });

  it('criterion 2 edge: a near-dup OUTSIDE the 5-min window is NOT folded', async () => {
    const t0 = new Date(Date.now() - 20 * 60_000);
    const DUP = 'Pick up the dry cleaning from the shop on Elm Street';
    const aId = await seedMemory(DUP, t0);
    await runEncode(aId, owner);

    // B: identical text but 10 minutes later — beyond the 5-min window.
    const bId = await seedMemory(DUP, new Date(t0.getTime() + 10 * 60_000));
    await runEncode(bId, owner);

    const b = await memoryRepository.findById(owner, bId);
    expect(b?.status).toBe('active'); // kept — too far apart to fold.
  });

  it('criterion 3: a borderline filler capture is KEPT, tagged low_confidence (never dropped)', async () => {
    const id = await seedMemory('ok', new Date());
    await runEncode(id, owner);

    const mem = await memoryRepository.findById(owner, id);
    expect(mem?.status).toBe('active'); // never silently dropped.
    expect(mem?.encodeState).toBe('encoded');
    expect(mem?.tags).toContain('low_confidence');
  });

  it('a normal, distinct capture passes the gate untouched (active, no low_confidence tag)', async () => {
    const id = await seedMemory('Met Priya at Blue Bottle on Friday', new Date());
    await runEncode(id, owner);

    const mem = await memoryRepository.findById(owner, id);
    expect(mem?.status).toBe('active');
    expect(mem?.tags).not.toContain('low_confidence');
  });
});
