import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';

/**
 * Hermetic DB-gated test for the versioned re-encode backfill (#103, §04).
 *
 * Drives `runEncoderBackfill({ now })` IN-PROCESS with an injected fixed clock,
 * against the deterministic fake providers (vitest.config / global-setup pin
 * *_PROVIDER=fake) — fully offline, no network (AC "hermetic via the fake
 * provider"). Coverage vs the acceptance criteria:
 *  - AC "every newly-encoded object carries the current version": a fresh encode
 *    via `runEncode` stamps `encoder_version = CURRENT_ENCODER_VERSION`.
 *  - AC "re-encodes only stale rows": a STALE row (encoder_version < current) is
 *    re-encoded + advanced to current; a FRESH row (already current) is untouched
 *    (its version + updatedAt do not move).
 *  - AC "preserves prior provenance.history": the stale row's pre-existing history
 *    entries all survive the re-encode (the backfill only ever APPENDS).
 *
 * Same DB gating as the other integration suites: unset/unreachable DATABASE_URL
 * skips so `pnpm test` stays green where no DB is present.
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

describe.skipIf(!dbReachable)('versioned re-encode backfill (#103, §04)', () => {
  let sql: (typeof import('../src/db/client.js'))['sql'];
  let memoryRepository: (typeof import('../src/modules/memory/memory.repository.js'))['memoryRepository'];
  let runEncode: (typeof import('../src/modules/memory/encode-queue.js'))['runEncode'];
  let runEncoderBackfill: (typeof import('../src/modules/memory/encoder-backfill-queue.js'))['runEncoderBackfill'];
  let selectStaleByEncoderVersion: (typeof import('../src/modules/memory/encoder-backfill-queue.js'))['selectStaleByEncoderVersion'];
  let CURRENT_ENCODER_VERSION: (typeof import('../src/modules/memory/encoder-version.js'))['CURRENT_ENCODER_VERSION'];
  let owner: string;

  // A fixed clock so the run is asserted over simulated time (§2.6 inject now).
  const NOW = new Date('2026-01-15T12:00:00.000Z');

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const encodeMod = await import('../src/modules/memory/encode-queue.js');
    const backfillMod = await import('../src/modules/memory/encoder-backfill-queue.js');
    const versionMod = await import('../src/modules/memory/encoder-version.js');
    sql = clientMod.sql;
    memoryRepository = repoMod.memoryRepository;
    runEncode = encodeMod.runEncode;
    runEncoderBackfill = backfillMod.runEncoderBackfill;
    selectStaleByEncoderVersion = backfillMod.selectStaleByEncoderVersion;
    CURRENT_ENCODER_VERSION = versionMod.CURRENT_ENCODER_VERSION;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Backfill User', 'x')
    `;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /**
   * Insert an active, ENCODED memory at a chosen `encoderVersion` with a couple of
   * pre-existing provenance.history entries (a prior summary rewrite trail). The
   * capture-time `type` is `episodic` so a re-encode's classifier can move it,
   * proving the pipeline actually re-ran.
   */
  async function seedEncoded(text: string, encoderVersion: number): Promise<string> {
    const at = NOW.toISOString();
    const id = randomUUID();
    const memory: Memory = {
      id,
      userId: owner,
      type: 'episodic',
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: text,
      text,
      summary: text,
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
      provenance: {
        origin: { source: 'text', at },
        // Two prior entries: the v1-era trail the backfill MUST preserve.
        history: [
          { v: 2, summary: 'first rewrite', cause: 'summarize', at },
          { v: 3, summary: 'type=episodic', cause: 'classify', at },
        ],
      },
      typeAttrs: {},
      version: 3,
      encoderVersion,
      isPrivate: false,
      createdAt: at,
      updatedAt: at,
      lastAccessedAt: null,
      heatAt: null,
      tierChangedAt: null,
    };
    await memoryRepository.insert(memory);
    return id;
  }

  it('a fresh encode stamps the current encoder_version (AC1)', async () => {
    // Seed a pending capture at version 0 (pre-encode), then run the real encode.
    const id = randomUUID();
    const at = NOW.toISOString();
    await memoryRepository.insert({
      id,
      userId: owner,
      type: 'episodic',
      status: 'active',
      encodeState: 'pending',
      source: 'text',
      rawText: 'Priya is allergic to peanuts',
      text: 'Priya is allergic to peanuts',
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
      provenance: { origin: { source: 'text', at }, history: [] },
      typeAttrs: {},
      version: 1,
      encoderVersion: 0,
      isPrivate: false,
      createdAt: at,
      updatedAt: at,
      lastAccessedAt: null,
      heatAt: null,
      tierChangedAt: null,
    });
    await runEncode(id, owner);
    const row = await memoryRepository.findById(owner, id);
    expect(row?.encodeState).toBe('encoded');
    expect(row?.encoderVersion).toBe(CURRENT_ENCODER_VERSION);
  });

  it('selectStaleByEncoderVersion returns only rows below the target (AC)', async () => {
    const staleId = await seedEncoded('met Priya at the cafe', CURRENT_ENCODER_VERSION - 1);
    await seedEncoded('Priya is allergic to peanuts', CURRENT_ENCODER_VERSION); // fresh

    const stale = await selectStaleByEncoderVersion(CURRENT_ENCODER_VERSION, 100);
    expect(stale.map((r) => r.id)).toEqual([staleId]);
  });

  it('re-encodes ONLY stale rows and preserves prior provenance.history (AC)', async () => {
    // A STALE row (below current) and a FRESH row (already current).
    const staleId = await seedEncoded('Priya is allergic to peanuts', CURRENT_ENCODER_VERSION - 1);
    const freshId = await seedEncoded('met Priya at the cafe', CURRENT_ENCODER_VERSION);

    const freshBefore = await memoryRepository.findById(owner, freshId);

    const summary = await runEncoderBackfill({ now: NOW });

    // Exactly one row was re-encoded — the stale one.
    expect(summary.reencodedCount).toBe(1);
    expect(summary.targetVersion).toBe(CURRENT_ENCODER_VERSION);

    // The stale row is now at the current encoder version...
    const staleAfter = await memoryRepository.findById(owner, staleId);
    expect(staleAfter?.encoderVersion).toBe(CURRENT_ENCODER_VERSION);
    // ...and its PRIOR history entries all survive (reversible: only appends).
    const priorCauses = staleAfter!.provenance.history
      .filter((h) => h.summary === 'first rewrite' || (h.cause === 'classify' && h.v === 3))
      .map((h) => h.v);
    expect(priorCauses).toEqual(expect.arrayContaining([2, 3]));
    // The re-encode APPENDED (never shrank) the trail.
    expect(staleAfter!.provenance.history.length).toBeGreaterThanOrEqual(2);

    // The FRESH row was NOT touched: its encoder_version, version and derived
    // fields are exactly as seeded (the backfill skipped it).
    const freshAfter = await memoryRepository.findById(owner, freshId);
    expect(freshAfter?.encoderVersion).toBe(CURRENT_ENCODER_VERSION);
    expect(freshAfter?.version).toBe(freshBefore?.version);
    expect(freshAfter?.updatedAt).toBe(freshBefore?.updatedAt);
    expect(freshAfter?.provenance.history.length).toBe(freshBefore?.provenance.history.length);
  });

  it('is idempotent: a second run with everything current re-encodes nothing', async () => {
    await seedEncoded('Priya is allergic to peanuts', CURRENT_ENCODER_VERSION - 1);
    await runEncoderBackfill({ now: NOW });
    const second = await runEncoderBackfill({ now: NOW });
    expect(second.reencodedCount).toBe(0);
  });
});
