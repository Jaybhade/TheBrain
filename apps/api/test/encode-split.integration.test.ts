import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';

/**
 * Encoder multi-object split stage — one capture → N objects (#102, §04.5).
 *
 * Drives capture + encode IN-PROCESS via the service `capture` (which stamps the
 * UUIDv7 `parent_capture` + the deterministic index-0 child id) and the exported
 * `runEncode`, so the test asserts the fan-out end-to-end through the DB. All
 * providers are the deterministic fakes (vitest.config / global-setup pin
 * LLM_PROVIDER=fake) — fully hermetic, no network (AC3). The Vitest globalSetup
 * created the `*_test` DB + ran migrations; when DATABASE_URL is unset/unreachable
 * the suite skips so `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('encoder multi-object split (#102)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let memoryRepository: (typeof import('../src/modules/memory/memory.repository.js'))['memoryRepository'];
  let memoryService: (typeof import('../src/modules/memory/memory.service.js'))['memoryService'];
  let runEncode: (typeof import('../src/modules/memory/encode-queue.js'))['runEncode'];
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const svcMod = await import('../src/modules/memory/memory.service.js');
    const queueMod = await import('../src/modules/memory/encode-queue.js');
    sql = clientMod.sql;
    memoryRepository = repoMod.memoryRepository;
    memoryService = svcMod.memoryService;
    runEncode = queueMod.runEncode;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Split User', 'x')
    `;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /**
   * Capture `text`, run the encoder on the index-0 row (which splits + enqueues
   * siblings), then encode every sibling the split produced so the whole capture
   * lands `encoded`. Returns the full ordered object set sharing one
   * `parent_capture`. (In production the pg-boss worker drains the enqueued
   * children; here we drive them deterministically for a hermetic assertion.)
   */
  async function captureAndEncodeAll(text: string): Promise<Memory[]> {
    const { memoryId } = await memoryService.capture(owner, {
      text,
      source: 'text',
      idempotencyKey: randomUUID(),
    });
    await runEncode(memoryId, owner);

    const parent = await memoryRepository.findById(owner, memoryId);
    const parentCapture = parent!.parentCapture!;

    // Encode any pending siblings the split fanned out (index 1..N-1).
    for (const sib of await memoryRepository.findByParentCapture(owner, parentCapture)) {
      if (sib.encodeState !== 'encoded') await runEncode(sib.id, owner);
    }
    return memoryRepository.findByParentCapture(owner, parentCapture);
  }

  it('AC1: "call the dentist Friday and Priya is allergic to peanuts" → prospective + semantic under one parent_capture', async () => {
    const objects = await captureAndEncodeAll(
      'Call the dentist Friday and Priya is allergic to peanuts',
    );

    // Two independent objects were produced from the one capture.
    expect(objects).toHaveLength(2);

    // They share exactly ONE parent_capture (§04.5: siblings link to the parent).
    const parents = new Set(objects.map((o) => o.parentCapture));
    expect(parents.size).toBe(1);
    expect([...parents][0]).toBeTruthy();

    // …and both retain the SAME origin_text (the raw capture) for reconstruction.
    const origins = new Set(objects.map((o) => o.originText));
    expect(origins.size).toBe(1);
    expect([...origins][0]).toBe('Call the dentist Friday and Priya is allergic to peanuts');

    // One is prospective (the dentist reminder — future time armed), one semantic
    // (the durable fact about Priya). Order-independent on the type set.
    const types = objects.map((o) => o.type).sort();
    expect(types).toEqual(['prospective', 'semantic']);

    // Each object encoded independently to its own slice — never the whole capture.
    const dentist = objects.find((o) => o.type === 'prospective')!;
    const allergy = objects.find((o) => o.type === 'semantic')!;
    expect(dentist.text.toLowerCase()).toContain('dentist');
    expect(dentist.text.toLowerCase()).not.toContain('peanuts');
    expect(allergy.text.toLowerCase()).toContain('peanuts');
    expect(allergy.text.toLowerCase()).not.toContain('dentist');
    for (const o of objects) expect(o.encodeState).toBe('encoded');
  });

  it('AC2: re-processing the same capture creates NO duplicate objects (uuid5 + ON CONFLICT)', async () => {
    const first = await captureAndEncodeAll(
      'Call the dentist Friday and Priya is allergic to peanuts',
    );
    expect(first).toHaveLength(2);
    const parentCapture = first[0]!.parentCapture!;
    const idsBefore = first.map((o) => o.id).sort();

    // Re-run the encoder over EVERY object (index 0 + siblings) — a replay/backfill.
    for (const o of first) await runEncode(o.id, owner);

    const after = await memoryRepository.findByParentCapture(owner, parentCapture);
    // Still exactly two objects with the SAME ids — the deterministic uuid5 child
    // ids + ON CONFLICT DO NOTHING collapsed the re-insert to a no-op.
    expect(after).toHaveLength(2);
    expect(after.map((o) => o.id).sort()).toEqual(idsBefore);

    // A raw DB count on parent_capture is the ground truth: no duplicates leaked.
    const [{ n }] = (await sql`
      SELECT count(*)::int AS n FROM memories WHERE parent_capture = ${parentCapture}
    `) as unknown as [{ n: number }];
    expect(n).toBe(2);
  });

  it('a single-memory capture stays ONE object (N=1 — the single-object path is preserved)', async () => {
    const objects = await captureAndEncodeAll('met Priya at the cafe');
    expect(objects).toHaveLength(1);
    const only = objects[0]!;
    expect(only.type).toBe('episodic');
    // Its parent_capture is set (stamped at capture) and origin_text is its text.
    expect(only.parentCapture).toBeTruthy();
    expect(only.originText).toBe('met Priya at the cafe');
    expect(only.id).toBe(objects[0]!.id);
    expect(only.encodeState).toBe('encoded');
  });
});
