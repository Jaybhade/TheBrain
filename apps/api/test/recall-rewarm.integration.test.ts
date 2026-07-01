import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * On-access re-warm — instant promotion to HOT (#131, ADR-0003 §06.3).
 *
 * A recall does the one cheap synchronous thing: stamp `last_accessed_at`, bump
 * `access_count`, recompute `heat`, stamp `heat_at`/`tier_changed_at`, and
 * promote the object straight to HOT — bypassing dwell + bands (recall always
 * wins). We drive the recall through the service `getById` (the owner-scoped,
 * tombstone-aware single-object read) and assert both the RETURNED view and the
 * PERSISTED row re-warmed.
 *
 * Seeds a COOL fixture with a KNOWN access_count and an OLD last_accessed_at via
 * raw SQL so the pre-state is unambiguous. Same DB gating + harness as the other
 * integration suites: when DATABASE_URL is unset/unreachable the suite skips so
 * `pnpm test` stays green. The Vitest globalSetup created the `*_test` DB and
 * applied migrations (including 0011's heat_at/tier_changed_at columns).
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

describe.skipIf(!dbReachable)('recall re-warm to HOT (#131)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryService: typeof import('../src/modules/memory/memory.service.js')['memoryService'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const serviceMod = await import('../src/modules/memory/memory.service.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    sql = clientMod.sql;
    memoryService = serviceMod.memoryService;
    memoryRepository = repoMod.memoryRepository;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Rewarm User', 'x')
    `;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /**
   * Seed a COOL, active memory with a KNOWN access_count and an OLD
   * last_accessed_at (30 days ago), and null heat metadata — the pre-state of a
   * cooled-off object that has never been re-warmed. Raw SQL so the fixture is
   * exactly as specified (the service/repo never write `tier='cool'` directly).
   */
  async function seedCool(userId: string, accessCount: number): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO memories (
        id, user_id, type, status, encode_state, source, raw_text, text,
        heat, tier, salience, confidence, access_count, last_accessed_at,
        heat_at, tier_changed_at
      ) VALUES (
        ${id}, ${userId}, 'semantic', 'active', 'encoded', 'text',
        'a fact that cooled off', 'a fact that cooled off',
        0.15, 'cool', 0.5, 0.7, ${accessCount}, now() - interval '30 days',
        NULL, NULL
      )
    `;
    return id;
  }

  it('AC1: recalling a COOL object snaps tier to hot and resets last_accessed_at', async () => {
    const id = await seedCool(owner, 3);

    const before = new Date();
    const recalled = await memoryService.getById(owner, id);

    // Returned view is the re-warmed one (single UPDATE … RETURNING).
    expect(recalled).not.toBeNull();
    expect(recalled!.tier).toBe('hot');
    // last_accessed_at reset to ~now (was 30 days ago).
    expect(recalled!.lastAccessedAt).not.toBeNull();
    expect(new Date(recalled!.lastAccessedAt!).getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1000,
    );
    // heat_at + tier_changed_at stamped (were null on the cooled fixture).
    expect(recalled!.heatAt).not.toBeNull();
    expect(recalled!.tierChangedAt).not.toBeNull();

    // And the change is PERSISTED, not just reflected in the return value.
    const [row] = await sql`SELECT tier, last_accessed_at, heat_at, tier_changed_at
      FROM memories WHERE id = ${id}`;
    expect(row!.tier).toBe('hot');
    expect(row!.last_accessed_at).not.toBeNull();
    expect(row!.heat_at).not.toBeNull();
    expect(row!.tier_changed_at).not.toBeNull();
  });

  it('AC2: access_count increments by exactly one per recall', async () => {
    const id = await seedCool(owner, 3);

    const first = await memoryService.getById(owner, id);
    expect(first!.accessCount).toBe(4); // 3 → +1

    // A second recall bumps by exactly one more — not a batch, not a re-stamp.
    const second = await memoryService.getById(owner, id);
    expect(second!.accessCount).toBe(5);

    const [row] = await sql`SELECT access_count FROM memories WHERE id = ${id}`;
    expect(row!.access_count).toBe(5);
  });

  it('recomputes heat while still forcing tier=hot (recall bypasses the bands)', async () => {
    // A `semantic` fixture recalled with a small access_count computes a heat
    // BELOW the HOT band (≥0.60) — proving the tier is FORCED, not bucketed.
    const id = await seedCool(owner, 1);

    const recalled = await memoryService.getById(owner, id);
    expect(recalled!.tier).toBe('hot');
    // Heat is freshly recomputed (last_accessed reset ⇒ rec≈1), not the seeded 0.15.
    expect(recalled!.heat).not.toBe(0.15);
    // …yet it is well below the HOT threshold, so `hot` came from the forced
    // promotion, not from `tierForHeat(heat)`.
    expect(recalled!.heat).toBeLessThan(0.6);
  });

  it("owner-scoping: another user's getById does not re-warm the row", async () => {
    const id = await seedCool(owner, 3);

    const other = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${other}, ${`u-${other}@test.local`}, 'Other User', 'x')`;

    // The non-owner read resolves to null (404), and must NOT touch the row.
    const seen = await memoryService.getById(other, id);
    expect(seen).toBeNull();

    const stillCool = await memoryRepository.findById(owner, id);
    expect(stillCool!.tier).toBe('cool');
    expect(stillCool!.accessCount).toBe(3); // unchanged — no re-warm
    expect(stillCool!.heatAt).toBeNull();
  });

  it('a tombstoned memory is not re-warmed (reads as absent)', async () => {
    const id = await seedCool(owner, 3);
    await memoryService.deleteMemory(owner, id); // status → tombstoned

    const seen = await memoryService.getById(owner, id);
    expect(seen).toBeNull();

    // No re-warm: tier stays cool, access_count unchanged (bypass findById's
    // owner scope with a raw read since the row is tombstoned).
    const [row] = await sql`SELECT tier, access_count, heat_at FROM memories WHERE id = ${id}`;
    expect(row!.tier).toBe('cool');
    expect(row!.access_count).toBe(3);
    expect(row!.heat_at).toBeNull();
  });
});
