import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * J6 insight mining — DB-backed behaviour (#202, ADR-0008 §08.8). Proves the ACs
 * against real Postgres: a neglected prospective intent surfaces exactly one
 * digest-classed insight, idempotent across re-runs; emotional insights never
 * leave the digest path (never pushed); below-threshold candidates produce zero
 * rows. DB-gated like the other integration suites.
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

describe.skipIf(!dbReachable)('J6 insight mining (#202)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let runJ6: typeof import('../src/modules/memory/consolidation/j6.js')['runJ6'];
  let owner: string;
  const NOW = new Date();
  const NIGHT = '2026-07-07';

  beforeEach(async () => {
    sql = (await import('../src/db/client.js')).sql;
    runJ6 = (await import('../src/modules/memory/consolidation/j6.js')).runJ6;
    await sql`TRUNCATE TABLE notifications, topic_feedback, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${owner}, ${`u-${owner}@test.local`}, 'J6 User', 'x')`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** A neglected prospective intent: past its soft deadline (ttl), still armed. */
  async function seedNeglectedIntent(text: string, salience: number): Promise<string> {
    const id = randomUUID();
    const ttl = new Date(NOW.getTime() - 24 * 60 * 60 * 1000); // yesterday → overdue
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, type_attrs, ttl_at, created_at)
      VALUES (${id}, ${owner}, 'prospective', 'active', 'encoded', 'text', ${text}, ${text}, ${text},
        0.5, 'cool', ${salience}, 0.8, '[]'::jsonb, '[]'::jsonb,
        ${JSON.stringify({ triggerSpec: 'someday', fireState: 'armed' })}::jsonb, ${ttl.toISOString()}, ${NOW.toISOString()})
    `;
    return id;
  }

  /** One emotional memory tagged `tag`, at intensity `arousal`, within the window. */
  async function seedEmotional(tag: string, arousal: number): Promise<void> {
    const id = randomUUID();
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary,
        heat, tier, salience, confidence, entities, tags, type_attrs, created_at)
      VALUES (${id}, ${owner}, 'emotional', 'active', 'encoded', 'text', 'felt it', 'felt it', 'felt it',
        0.5, 'cool', 0.5, 0.8, '[]'::jsonb, ${JSON.stringify([tag])}::jsonb,
        ${JSON.stringify({ valence: -0.5, arousal })}::jsonb, ${NOW.toISOString()})
    `;
  }

  // AC1: neglected intent → exactly one digest-classed insight; idempotent across re-runs.
  it('surfaces exactly one insight for a neglected intent, digest-classed, idempotent', async () => {
    await seedNeglectedIntent('ship the tax documents', 0.8);

    const first = await runJ6({ userId: owner, night: NIGHT, now: NOW });
    expect(first.surfaced).toBe(1);

    const rows = await sql<{ trigger: string; delivered_at: Date | null; delivery_key: string }[]>`
      SELECT trigger, delivered_at, delivery_key FROM notifications WHERE user_id = ${owner}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.trigger).toBe('insight');
    // Digest-classed: never pushed (delivered_at stays null; it flows via the digest sink).
    expect(rows[0]!.delivered_at).toBeNull();
    expect(rows[0]!.delivery_key).toMatch(/^insight:[0-9a-f]{16}:2026-07-07$/);

    // Idempotent: a re-run of the same night claims the same key → no new row, no re-ping.
    const second = await runJ6({ userId: owner, night: NIGHT, now: NOW });
    expect(second.surfaced).toBe(0);
    expect(second.duplicates).toBe(1);
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications WHERE user_id = ${owner}`;
    expect(n).toBe(1);
  });

  // AC2: emotional insights never leave the digest path (never pushed).
  it('routes an emotional pattern to digest and never pushes it', async () => {
    await seedEmotional('deadlines', 0.9);
    await seedEmotional('deadlines', 0.9);
    await seedEmotional('deadlines', 0.9);

    const result = await runJ6({ userId: owner, night: NIGHT, now: NOW });
    expect(result.surfaced).toBeGreaterThanOrEqual(1);

    // The emotional insight exists, and NOTHING J6 created was pushed (delivered_at null).
    const emotional = await sql<{ id: string }[]>`
      SELECT id FROM notifications WHERE user_id = ${owner} AND trigger = 'insight' AND title = 'An emotional pattern'`;
    expect(emotional.length).toBe(1);
    const [{ pushed }] = await sql<{ pushed: number }[]>`
      SELECT count(*)::int AS pushed FROM notifications WHERE user_id = ${owner} AND delivered_at IS NOT NULL`;
    expect(pushed).toBe(0);
  });

  // AC3: below-threshold candidates produce zero rows.
  it('produces zero rows for a below-threshold (low-salience) intent', async () => {
    await seedNeglectedIntent('trivial low-priority note', 0.0);

    const result = await runJ6({ userId: owner, night: NIGHT, now: NOW });
    expect(result.suppressed).toBe(1);
    expect(result.surfaced).toBe(0);
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications WHERE user_id = ${owner}`;
    expect(n).toBe(0);
  });
});
