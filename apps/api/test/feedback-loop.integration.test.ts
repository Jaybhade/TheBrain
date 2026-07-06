import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Notification feedback loop — DB-backed service (#120, ADR-0004 §07). Proves the
 * outcome → salience delta + per-topic multiplier + 3-dismissal mute proposal work
 * against the real `memories` + `topic_feedback` tables. DB-gated like the other
 * integration suites: skips when DATABASE_URL is unset/unreachable.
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

describe.skipIf(!dbReachable)('notification feedback loop (#120)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let recordNotificationOutcome: typeof import('../src/modules/notifications/feedback-service.js')['recordNotificationOutcome'];
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const svc = await import('../src/modules/notifications/feedback-service.js');
    sql = clientMod.sql;
    recordNotificationOutcome = svc.recordNotificationOutcome;
    await sql`TRUNCATE TABLE topic_feedback, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Feedback User', 'x')
    `;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Seed an active memory with a known salience + tags. */
  async function seedMemory(salience: number, tags: string[]): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text,
        heat, tier, salience, confidence, tags)
      VALUES (${id}, ${owner}, 'prospective', 'active', 'encoded', 'text',
        'call the dentist', 'call the dentist', 0.5, 'cool', ${salience}, 0.8, ${JSON.stringify(tags)})
    `;
    return id;
  }

  async function topicRow(topic: string) {
    const rows = await sql<{ multiplier: number; dismissal_count: number; muted: boolean }[]>`
      SELECT multiplier, dismissal_count, muted FROM topic_feedback
      WHERE user_id = ${owner} AND topic = ${topic}
    `;
    return rows[0];
  }

  // AC1: an engaged/dismissed signal moves salience by the specified delta.
  it('an engaged signal raises the memory salience by 0.15 and lifts the topic multiplier', async () => {
    const id = await seedMemory(0.5, ['dentist']);
    const res = await recordNotificationOutcome(owner, id, 'engaged');
    expect(res?.salience).toBeCloseTo(0.65, 5);

    const [row] = await sql<{ salience: number }[]>`SELECT salience FROM memories WHERE id = ${id}`;
    expect(row!.salience).toBeCloseTo(0.65, 5);
    expect((await topicRow('dentist'))!.multiplier).toBeCloseTo(1.15, 5);
  });

  it('a dismissed signal lowers salience by 0.18 and the topic multiplier', async () => {
    const id = await seedMemory(0.5, ['dentist']);
    const res = await recordNotificationOutcome(owner, id, 'dismissed');
    expect(res?.salience).toBeCloseTo(0.32, 5);
    expect((await topicRow('dentist'))!.multiplier).toBeCloseTo(0.82, 5);
    expect((await topicRow('dentist'))!.dismissal_count).toBe(1);
  });

  // AC2: 3 dismissals on a topic proposes a mute.
  it('proposes a mute after 3 dismissals on the same topic', async () => {
    const proposals: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const id = await seedMemory(0.5, ['dentist']); // a fresh notification each time
      const res = await recordNotificationOutcome(owner, id, 'dismissed');
      proposals.push(res!.muteProposals);
    }
    expect(proposals).toEqual([[], [], ['dentist']]); // only the 3rd proposes
    expect((await topicRow('dentist'))!.dismissal_count).toBe(3);
  });

  it('is owner-scoped + active-only: a missing memory is a no-op', async () => {
    expect(await recordNotificationOutcome(owner, randomUUID(), 'engaged')).toBeNull();
  });
});
