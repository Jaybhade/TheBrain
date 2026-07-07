import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryType, MemoryTypeAttrs } from '@thebrain/types';
import { memoryTypeAttrsFor } from '@thebrain/types';

/**
 * Encoder per-type attribute stage (#100, §11.7).
 *
 * Drives the encode work IN-PROCESS via the exported `runEncode` so the test can
 * assert the `typeAttrs` payload the stage STAMPED on the row, end to end through
 * the DB, and that it validates against the memory's own sub-schema
 * (`memoryTypeAttrsFor`). All providers are the deterministic fakes
 * (vitest.config / global-setup pin LLM_PROVIDER=fake) — fully hermetic, no
 * network (AC3). The Vitest globalSetup created the `*_test` DB + ran migrations;
 * when DATABASE_URL is unset/unreachable the suite skips so `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('encoder per-type attribute stage (#100)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let memoryRepository: (typeof import('../src/modules/memory/memory.repository.js'))['memoryRepository'];
  let runEncode: (typeof import('../src/modules/memory/encode-queue.js'))['runEncode'];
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
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'TypeAttrs User', 'x')
    `;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Insert a minimal active, pending memory (capture-time hardcoded episodic, typeAttrs {}). */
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

  /** Encode `text`, return the row's settled `{ type, typeAttrs }`. */
  async function encoded(text: string): Promise<{ type: MemoryType; typeAttrs: MemoryTypeAttrs }> {
    const id = await seedMemory(text);
    await runEncode(id, owner);
    const row = await memoryRepository.findById(owner, id);
    expect(row?.encodeState).toBe('encoded');
    return { type: row!.type, typeAttrs: row!.typeAttrs };
  }

  /** Every persisted payload must validate against the memory's own sub-schema. */
  function expectValid(type: MemoryType, typeAttrs: MemoryTypeAttrs): void {
    expect(memoryTypeAttrsFor(type).safeParse(typeAttrs).success).toBe(true);
  }

  it('AC1: episodic stores participants/location, schema-valid', async () => {
    const { type, typeAttrs } = await encoded('met Priya at Blue Bottle');
    expect(type).toBe('episodic');
    expectValid(type, typeAttrs);
    expect(typeAttrs).toMatchObject({ participants: ['Priya'], location: 'Blue Bottle' });
  });

  it('AC1: semantic stores subject/predicate, schema-valid', async () => {
    const { type, typeAttrs } = await encoded('Priya is allergic to peanuts');
    expect(type).toBe('semantic');
    expectValid(type, typeAttrs);
    expect(typeAttrs).toMatchObject({ subject: 'Priya', predicate: 'is allergic to peanuts' });
  });

  it('AC2: emotional stores valence/arousal in range, schema-valid', async () => {
    const { type, typeAttrs } = await encoded('felt anxious before the demo');
    expect(type).toBe('emotional');
    expectValid(type, typeAttrs);
    const { valence, arousal } = typeAttrs as { valence: number; arousal: number };
    expect(valence).toBeGreaterThanOrEqual(-1);
    expect(valence).toBeLessThanOrEqual(1);
    expect(arousal).toBeGreaterThanOrEqual(0);
    expect(arousal).toBeLessThanOrEqual(1);
  });

  it('AC2: procedural stores ordered steps, schema-valid', async () => {
    const { type, typeAttrs } = await encoded(
      'deploy runbook: build the image, run the tests, then ship it',
    );
    expect(type).toBe('procedural');
    expectValid(type, typeAttrs);
    expect((typeAttrs as { steps: string[] }).steps).toEqual([
      'build the image',
      'run the tests',
      'ship it',
    ]);
  });

  it('AC1: prospective attrs come from the reminder-arm override (triggerSpec/fireState)', async () => {
    // A concrete future time → the deterministic reminder-arm rule fires and owns
    // the prospective payload; the #100 stage deliberately does not touch it.
    const { type, typeAttrs } = await encoded('remember to call the dentist next Friday');
    expect(type).toBe('prospective');
    expectValid(type, typeAttrs);
    expect(typeAttrs).toMatchObject({ fireState: 'armed' });
    expect(typeof (typeAttrs as { triggerSpec?: string }).triggerSpec).toBe('string');
  });

  it('records the population on the version trail (provenance.history)', async () => {
    const id = await seedMemory('Priya is allergic to peanuts');
    await runEncode(id, owner);
    const row = await memoryRepository.findById(owner, id);
    const entry = row!.provenance.history.find((h) => h.cause === 'type-attrs');
    expect(entry).toBeDefined();
    expect(row!.version).toBeGreaterThan(1);
  });

  it('stability: re-encoding re-derives the same payload', async () => {
    const id = await seedMemory('Priya is allergic to peanuts');
    await runEncode(id, owner);
    const first = await memoryRepository.findById(owner, id);
    await runEncode(id, owner);
    const second = await memoryRepository.findById(owner, id);
    expect(second?.typeAttrs).toEqual(first?.typeAttrs);
  });
});
