import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryType } from '@thebrain/types';
import { FakeLlmProvider } from '../src/modules/memory/llm/fake.provider.js';

/**
 * Encoder type-classifier stage — the real 5-type classifier (#96, §11.7).
 *
 * Drives the encode work IN-PROCESS via the exported `runEncode` so the test can
 * assert the `type` the classifier stage STAMPED on the row, end to end through
 * the DB. All providers are the deterministic fakes (vitest.config / global-setup
 * pin LLM_PROVIDER=fake) — fully hermetic, no network (AC2). The Vitest
 * globalSetup created the `*_test` DB + ran migrations; when DATABASE_URL is
 * unset/unreachable the suite skips so `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('encoder type-classifier stage (#96)', () => {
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
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Classify User', 'x')
    `;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /**
   * Insert a minimal active, pending memory hardcoded to `episodic` at capture
   * time (exactly what `memory.service.ts` writes) so a green assertion proves
   * the classifier CHANGED it — not that it happened to already match.
   */
  async function seedMemory(text: string): Promise<string> {
    const now = new Date().toISOString();
    const id = randomUUID();
    await memoryRepository.insert({
      id,
      userId: owner,
      type: 'episodic', // the capture-time hardcode this ticket replaces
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

  async function encodedType(text: string): Promise<MemoryType | undefined> {
    const id = await seedMemory(text);
    await runEncode(id, owner);
    const row = await memoryRepository.findById(owner, id);
    expect(row?.encodeState).toBe('encoded');
    return row?.type;
  }

  it('AC1: a fact is classified semantic (not the hardcoded episodic)', async () => {
    expect(await encodedType('Priya is allergic to peanuts')).toBe('semantic');
  });

  it('AC1: an event is classified episodic', async () => {
    // A bare past-tense event with NO parseable future time — stays episodic
    // (the reminder-arm override does not fire).
    expect(await encodedType('met Priya at the cafe')).toBe('episodic');
  });

  it('AC1: a future intention is classified prospective', async () => {
    // "next Friday" is a concrete future time, so the deterministic reminder-arm
    // rule (the high-precision override) fires and stamps prospective — the model
    // classifier and the override agree here.
    expect(await encodedType('remember to call the dentist next Friday')).toBe('prospective');
  });

  it('the deterministic future-time rule OVERRIDES the model to prospective', async () => {
    const note = 'remind me to submit the report in 30 minutes';
    // The fake MODEL classifier alone does NOT call this prospective — it has no
    // future-time keyword it recognises ("in 30 minutes" is relative), so it
    // defaults to episodic. This isolates the override: only the deterministic
    // reminder-arm rule (chrono parses the future time) can make it prospective.
    expect((await new FakeLlmProvider().classifyType(note)).type).toBe('episodic');

    // Through the full encode pipeline the reminder-arm rule fires and arms it
    // prospective — the high-precision override wins over the model's guess
    // (issue: "keep the deterministic prospective rule as a high-precision override").
    expect(await encodedType(note)).toBe('prospective');
  });

  it('records the classification on the version trail (provenance.history)', async () => {
    const id = await seedMemory('felt anxious before the demo');
    await runEncode(id, owner);
    const row = await memoryRepository.findById(owner, id);
    expect(row?.type).toBe('emotional');
    // version bumped past 1 (capture) and a classify entry recorded.
    expect(row!.version).toBeGreaterThan(1);
    const classifyEntry = row!.provenance.history.find((h) => h.cause === 'classify');
    expect(classifyEntry?.summary).toContain('emotional');
  });

  it('stability: re-encoding a capture re-classifies to the same type', async () => {
    const id = await seedMemory('Priya is allergic to peanuts');
    await runEncode(id, owner);
    const first = await memoryRepository.findById(owner, id);
    await runEncode(id, owner);
    const second = await memoryRepository.findById(owner, id);
    expect(second?.type).toBe(first?.type);
    expect(second?.type).toBe('semantic');
  });
});
