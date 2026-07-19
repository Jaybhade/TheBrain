import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * HOT-recall latency telemetry surfaced at GET /admin/stats (#308, §13.2 crit 2).
 *
 * The synchronous `ask` retrieval (embed → doorway fan-out → RRF fusion → rerank)
 * is timed into a process-local reservoir (`recall-latency.ts`, mirroring the #73
 * capture-ACK reservoir) and exposed as `recallLatency` on the stats payload. This
 * is the M11 "verify the real way" for the AC "confirm p95 appears in /admin/stats":
 * we drive a real capture → encode → ask over the HTTP surface and read the stat
 * back, rather than asserting the reservoir in isolation (that is the unit test).
 *
 * Acceptance criteria proven here against the real DB + HTTP surface:
 *  1. After at least one `ask`, `recallLatency.count >= 1` (a sample was recorded).
 *  2. `recallLatency.p95` is a finite number `>= 0` (a real p95, never NaN).
 *
 * DB-gated: when Postgres is unreachable the suite skips so `pnpm test` stays green.
 * The reservoir is process-local module state shared across the serial suite, so we
 * assert `>= 1` (not an exact count) — robust to samples from sibling suites.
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

interface RecallLatency {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

describe.skipIf(!dbReachable)('recall latency telemetry at /admin/stats (#308)', () => {
  let app: import('express').Express;
  let sql: (typeof import('../src/db/client.js'))['sql'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** Register an admin (stats is `requireRole('admin')`) and return its token. */
  async function admin(): Promise<{ id: string; token: string }> {
    const email = `admin-${randomUUID()}@test.local`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'super-secret-pw', displayName: 'Admin' });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = 'admin' WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    return { id, token: login.body.data.tokens.accessToken };
  }

  /** Capture a memory and poll until the async encoder marks it `encoded`. */
  async function captureEncoded(auth: string, text: string): Promise<void> {
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text, source: 'text', idempotencyKey: randomUUID() });
    expect(capture.status).toBe(202);
    const memoryId: string = capture.body.data.memoryId;

    const deadline = Date.now() + 10000;
    let encodeState: string | undefined;
    while (Date.now() < deadline) {
      const [row] = await sql<{ encode_state: string }[]>`
        SELECT encode_state FROM memories WHERE id = ${memoryId}
      `;
      encodeState = row?.encode_state;
      if (encodeState === 'encoded') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(encodeState).toBe('encoded');
  }

  it('records a synchronous recall sample and surfaces p95 at /admin/stats', async () => {
    const { token } = await admin();
    const auth = `Bearer ${token}`;

    // Real recall path: capture → encode → ask (the query matches the memory so
    // retrieval fans out and fuses for real, not an empty short-circuit).
    const text = 'Priya is allergic to peanuts';
    await captureEncoded(auth, text);

    const ask = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: text });
    expect(ask.status).toBe(200);

    // AC: the sample appears on the stats payload as a real, finite p95.
    const res = await request(app).get('/api/admin/stats').set('Authorization', auth);
    expect(res.status).toBe(200);
    const recallLatency = res.body.data.recallLatency as RecallLatency;

    expect(recallLatency).toBeTruthy();
    expect(recallLatency.count).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(recallLatency.p95)).toBe(true);
    expect(recallLatency.p95).toBeGreaterThanOrEqual(0);
    // p50 <= p95 <= max is the invariant of a well-formed percentile summary.
    expect(recallLatency.p50).toBeLessThanOrEqual(recallLatency.p95);
    expect(recallLatency.p95).toBeLessThanOrEqual(recallLatency.max);
  });
});
