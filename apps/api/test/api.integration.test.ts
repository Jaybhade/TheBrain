import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * End-to-end API integration tests over the product loop:
 *   register → login → capture → list → ask, plus the 401 path.
 *
 * Gated on a reachable Postgres: when DATABASE_URL is unset or the server is
 * down, the whole suite is skipped so `pnpm test` stays green. Locally (DB up)
 * and in CI (Postgres service) it runs for real. The Vitest globalSetup has
 * already created the `*_test` database and applied migrations.
 */

const databaseUrl = process.env.DATABASE_URL;

/** Fast connectivity probe so an unreachable DB skips rather than hangs/fails. */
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

describe.skipIf(!dbReachable)('API integration — the memory loop', () => {
  // Imported lazily so the DB client only connects when the suite runs.
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    // Hermetic state between tests.
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    // Encode durability now lives in pg-boss (#49): the worker runs in the
    // global-setup process and is stopped in global teardown. This suite still
    // constructs a producer-side pg-boss instance via the controller's
    // `enqueueEncode`, so stop it (and close the DB client) to leave no open
    // handles — replaces the old `drainEncodes()` teardown.
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  function uniqueEmail(): string {
    return `user-${randomUUID()}@test.thebrain.local`;
  }

  async function registerAndLogin() {
    const email = uniqueEmail();
    const password = 'super-secret-pw';

    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email, password, displayName: 'Test User' });
    expect(reg.status).toBe(201);
    expect(reg.body.ok).toBe(true);
    expect(reg.body.data.user.email).toBe(email);
    expect(reg.body.data.tokens.accessToken).toBeTypeOf('string');

    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    expect(login.body.ok).toBe(true);
    const accessToken: string = login.body.data.tokens.accessToken;
    expect(accessToken).toBeTypeOf('string');
    return { email, accessToken };
  }

  /**
   * Force a user's tz to a fixed-offset zone where the CURRENT instant is local
   * midday, so quiet-hours holding (#116) never fires — the reminder-delivery
   * tests below assert immediate #9 fire-once behaviour, not quiet hours (which
   * has its own hermetic, fixed-clock suite). `Etc/GMT-N` is UTC+N, so we pick N
   * to land the current UTC hour on ~12:00 local.
   */
  async function forceDaytimeTz(email: string): Promise<void> {
    // Signed hours to add to UTC to reach ~12:00 local, in [-11, 12].
    let shift = 12 - new Date().getUTCHours();
    if (shift > 12) shift -= 24;
    if (shift < -11) shift += 24;
    // Etc/GMT sign is INVERTED: Etc/GMT-5 == UTC+5, Etc/GMT+5 == UTC-5.
    const tz = shift === 0 ? 'UTC' : `Etc/GMT${shift > 0 ? '-' : '+'}${Math.abs(shift)}`;
    await sql`UPDATE users SET tz = ${tz} WHERE email = ${email}`;
  }

  it('runs register → login → capture → list → ask', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    // CAPTURE
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({
        text: 'Remember to water the plants on Sunday',
        source: 'text',
        idempotencyKey: randomUUID(),
      });
    expect(capture.status).toBe(202);
    expect(capture.body.ok).toBe(true);
    expect(capture.body.data.accepted).toBe(true);
    expect(capture.body.data.memoryId).toBeTypeOf('string');

    // LIST
    const list = await request(app).get('/api/memory').set('Authorization', auth);
    expect(list.status).toBe(200);
    expect(list.body.ok).toBe(true);
    expect(Array.isArray(list.body.data.items)).toBe(true);
    expect(list.body.data.items.length).toBe(1);
    const item = list.body.data.items[0];
    expect(item.text).toBe('Remember to water the plants on Sunday');
    // § 11 fidelity: the summary contract carries confidence + summary now.
    expect(item.confidence).toBeTypeOf('number');
    expect(item).toHaveProperty('summary');
    expect(list.body.data).toHaveProperty('nextCursor', null);

    // ASK
    const ask = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: 'plants' });
    expect(ask.status).toBe(200);
    expect(ask.body.ok).toBe(true);
    expect(ask.body.data.answer).toBeTypeOf('string');
    expect(ask.body.data.confidence).toBeTypeOf('number');
    expect(Array.isArray(ask.body.data.citations)).toBe(true);

    // ASK with multi-turn context (#55) — accepts an optional conversationHistory
    // array and still returns a normal answer (criteria 1, 5, 6).
    const askWithHistory = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({
        query: 'and where do I keep them?',
        conversationHistory: [
          { role: 'user', content: 'do I have plants?' },
          { role: 'assistant', content: 'Yes, you mentioned plants.' },
        ],
      });
    expect(askWithHistory.status).toBe(200);
    expect(askWithHistory.body.ok).toBe(true);
    expect(askWithHistory.body.data.answer).toBeTypeOf('string');
    expect(Array.isArray(askWithHistory.body.data.citations)).toBe(true);
  });

  it('captures idempotently: same key → same memoryId, one row', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;
    const idempotencyKey = randomUUID();
    const payload = { text: 'idempotent thought', source: 'text', idempotencyKey };

    const first = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send(payload);
    expect(first.status).toBe(202);
    expect(first.body.data.accepted).toBe(true);

    // A retry with the SAME key must not double-write.
    const second = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send(payload);
    expect(second.status).toBe(202);
    expect(second.body.data.accepted).toBe(true);

    // Same durable id both times…
    expect(second.body.data.memoryId).toBe(first.body.data.memoryId);

    // …and exactly ONE row exists.
    const list = await request(app).get('/api/memory').set('Authorization', auth);
    expect(list.status).toBe(200);
    expect(list.body.data.items.length).toBe(1);
  });

  it('encodes asynchronously: capture is fast and encodeState reaches encoded', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    const startedAt = performance.now();
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text: 'encode me please', source: 'text', idempotencyKey: randomUUID() });
    const captureMs = performance.now() - startedAt;
    expect(capture.status).toBe(202);
    // The ACK must not block on encode work (generous bound for CI).
    expect(captureMs).toBeLessThan(400);

    // Poll list until the async encoder advances state to 'encoded'.
    const deadline = Date.now() + 10000;
    let encodeState: string | undefined;
    let item: { encodeState?: string; summary?: string | null } | undefined;
    while (Date.now() < deadline) {
      const list = await request(app).get('/api/memory').set('Authorization', auth);
      item = list.body.data.items[0];
      encodeState = item?.encodeState;
      if (encodeState === 'encoded') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(encodeState).toBe('encoded');
    // The summarize stage (#97) writes a real, non-empty structured summary
    // that is no longer the raw text — it is at most as long as the source.
    expect(item?.summary).toBeTruthy();
    expect((item?.summary ?? '').length).toBeLessThanOrEqual('encode me please'.length);
  });

  it('embeds on encode: stores a non-null 1024-dim vector (fake provider)', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    const text = 'embedding determinism check';
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text, source: 'text', idempotencyKey: randomUUID() });
    expect(capture.status).toBe(202);
    const memoryId: string = capture.body.data.memoryId;

    // Poll until the async encoder finishes (it embeds before marking encoded).
    const deadline = Date.now() + 10000;
    let encodeState: string | undefined;
    while (Date.now() < deadline) {
      const list = await request(app).get('/api/memory').set('Authorization', auth);
      encodeState = list.body.data.items[0]?.encodeState;
      if (encodeState === 'encoded') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(encodeState).toBe('encoded');

    // Read the embedding straight from the DB. pgvector returns the vector as a
    // text literal like "[0.1,0.2,...]"; parse it and assert the dimension.
    const [row] = await sql<{ embedding: string | null }[]>`
      SELECT embedding::text AS embedding FROM memories WHERE id = ${memoryId}
    `;
    expect(row?.embedding).toBeTruthy();
    const vector = JSON.parse(row!.embedding!) as number[];
    expect(Array.isArray(vector)).toBe(true);
    expect(vector.length).toBe(1024);

    // Determinism: the fake provider maps the same text → the same vector.
    const { FakeEmbeddingProvider } = await import('../src/modules/memory/embedding/index.js');
    const fake = new FakeEmbeddingProvider(1024);
    const [expected] = await fake.embed([text]);
    expect(expected!.length).toBe(1024);
    // Compare with tolerance: stored values round-trip through float4.
    for (let i = 0; i < 1024; i++) {
      expect(Math.abs(vector[i]! - expected![i]!)).toBeLessThan(1e-5);
    }
  });

  it('voice capture: transcribes, stores transcript as text, rawRef null, temp file discarded', async () => {
    const { writeFile, mkdtemp, access } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join, basename } = await import('node:path');

    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    // Write a tiny temp audio file outside UPLOAD_DIR; supertest attaches it and
    // multer copies it into UPLOAD_DIR. The fake transcriber echoes the multer
    // temp filename, so we assert on a stable prefix, not the exact name.
    const dir = await mkdtemp(join(tmpdir(), 'tbrain-voice-test-'));
    const srcPath = join(dir, 'note.webm');
    await writeFile(srcPath, Buffer.from('fake audio bytes'));

    const capture = await request(app)
      .post('/api/memory/capture-voice')
      .set('Authorization', auth)
      .field('idempotencyKey', randomUUID())
      .attach('audio', srcPath);
    expect(capture.status).toBe(202);
    expect(capture.body.ok).toBe(true);
    const memoryId: string = capture.body.data.memoryId;
    expect(memoryId).toBeTypeOf('string');

    // Poll until the async voice encoder finishes.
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

    // The transcript landed as `text`, and rawRef is null (no blob persisted).
    const [row] = await sql<{ text: string; raw_ref: string | null }[]>`
      SELECT text, raw_ref FROM memories WHERE id = ${memoryId}
    `;
    expect(row?.text).toMatch(/^\[fake transcript of /);
    expect(row?.raw_ref).toBeNull();

    // The temp upload file has been discarded. The fake transcript embeds the
    // multer temp filename — derive the UPLOAD_DIR path and assert it's gone.
    const uploadName = row!.text.replace('[fake transcript of ', '').replace(']', '');
    const { env } = await import('../src/config/env.js');
    const uploadPath = join(env.UPLOAD_DIR, basename(uploadName));
    await expect(access(uploadPath)).rejects.toThrow();

    await rm(dir, { recursive: true, force: true });
  });

  it('voice capture: an isPrivate=true multipart field marks the memory private (#207)', async () => {
    const { writeFile, mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const { accessToken } = await registerAndLogin();
    const dir = await mkdtemp(join(tmpdir(), 'tbrain-voice-priv-'));
    const srcPath = join(dir, 'note.webm');
    await writeFile(srcPath, Buffer.from('fake audio bytes'));

    const capture = await request(app)
      .post('/api/memory/capture-voice')
      .set('Authorization', `Bearer ${accessToken}`)
      .field('idempotencyKey', randomUUID())
      .field('isPrivate', 'true')
      .attach('audio', srcPath);
    expect(capture.status).toBe(202);
    const memoryId: string = capture.body.data.memoryId;

    const [row] = await sql<{ is_private: boolean }[]>`SELECT is_private FROM memories WHERE id = ${memoryId}`;
    expect(row?.is_private).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  /** Capture a memory and poll until the async encoder marks it `encoded`. */
  async function captureEncoded(auth: string, text: string): Promise<string> {
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text, source: 'text', idempotencyKey: randomUUID() });
    expect(capture.status).toBe(202);
    const memoryId: string = capture.body.data.memoryId;

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const [row] = await sql<{ encode_state: string }[]>`
        SELECT encode_state FROM memories WHERE id = ${memoryId}
      `;
      if (row?.encode_state === 'encoded') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const [row] = await sql<{ encode_state: string }[]>`
      SELECT encode_state FROM memories WHERE id = ${memoryId}
    `;
    expect(row?.encode_state).toBe('encoded');
    return memoryId;
  }

  it('recall: ANN retrieval cites the matching memory with high confidence (fake providers)', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    // Fake embeddings are hash-based, so ANN only matches (near-)identical text.
    const matchText = 'Priya is allergic to peanuts';
    const matchId = await captureEncoded(auth, matchText);
    // A second, distinct memory that must NOT be mis-cited.
    const otherId = await captureEncoded(auth, 'The deploy runbook lives in the wiki');

    const ask = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: matchText });
    expect(ask.status).toBe(200);
    expect(ask.body.ok).toBe(true);

    const { answer, confidence, citations } = ask.body.data;
    expect(answer).toBeTypeOf('string');
    // Grounded: the fake answerer composes from the retrieved text.
    expect(answer).toContain('peanuts');

    // The matching memory is cited; the distinct one is not mis-cited.
    const citedIds: string[] = citations.map((c: { memory: { id: string } }) => c.memory.id);
    expect(citedIds).toContain(matchId);
    expect(citedIds).not.toContain(otherId);

    // Identical text → cosine distance ~0 → similarity ~1 → high confidence.
    expect(confidence).toBeGreaterThan(0.8);
    const topCitation = citations.find(
      (c: { memory: { id: string } }) => c.memory.id === matchId,
    );
    expect(topCitation.score).toBeGreaterThan(0.8);
  });

  it('recall: unrelated query returns low confidence and no fabricated citations', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    await captureEncoded(auth, 'Priya is allergic to peanuts');

    const ask = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: 'What is the airspeed velocity of an unladen swallow?' });
    expect(ask.status).toBe(200);
    expect(ask.body.ok).toBe(true);

    // No close memory (hash-based fake embeddings won't match) → don't fabricate.
    expect(ask.body.data.citations).toEqual([]);
    expect(ask.body.data.confidence).toBeLessThan(0.2);
  });

  it('reminders: a near-future "remind me" capture fires a delivered notification (#9)', async () => {
    const { accessToken, email } = await registerAndLogin();
    await forceDaytimeTz(email); // keep this out of the quiet-hours window (#116)
    const auth = `Bearer ${accessToken}`;

    // Register a device token so the worker has somewhere to deliver.
    const reg = await request(app)
      .post('/api/notifications/register-token')
      .set('Authorization', auth)
      .send({ token: `ExponentPushToken[${randomUUID()}]`, platform: 'ios' });
    expect(reg.status).toBe(201);
    expect(reg.body.data.registered).toBe(true);

    // An intention with a near-future time → becomes prospective + scheduled.
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({
        text: 'remind me to call Sam in 1 second',
        source: 'text',
        idempotencyKey: randomUUID(),
      });
    expect(capture.status).toBe(202);
    const memoryId: string = capture.body.data.memoryId;

    // The encoder classifies it prospective + armed.
    {
      const deadline = Date.now() + 10000;
      let type: string | undefined;
      while (Date.now() < deadline) {
        const [row] = await sql<{ type: string; type_attrs: { fireState?: string } }[]>`
          SELECT type, type_attrs FROM memories WHERE id = ${memoryId}
        `;
        type = row?.type;
        if (type === 'prospective') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(type).toBe('prospective');
    }

    // After the (durable, pg-boss-delayed) reminder fires, a notification row
    // exists with delivered_at set — proving the worker created the row and the
    // FakePushSender recorded the send before markDelivered.
    const deadline = Date.now() + 15000;
    let notif: { id: string; delivered_at: string | null; trigger: string } | undefined;
    while (Date.now() < deadline) {
      const [row] = await sql<{ id: string; delivered_at: string | null; trigger: string }[]>`
        SELECT id, delivered_at, trigger FROM notifications WHERE memory_id = ${memoryId}
      `;
      notif = row;
      if (notif?.delivered_at) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(notif).toBeTruthy();
    expect(notif?.trigger).toBe('time');
    expect(notif?.delivered_at).toBeTruthy();

    // The memory's prospective fireState advanced to 'fired'.
    const [mem] = await sql<{ type_attrs: { fireState?: string } }[]>`
      SELECT type_attrs FROM memories WHERE id = ${memoryId}
    `;
    expect(mem?.type_attrs.fireState).toBe('fired');

    // It also surfaces via GET /notifications.
    const list = await request(app).get('/api/notifications').set('Authorization', auth);
    expect(list.status).toBe(200);
    expect(list.body.data.items.length).toBe(1);
    expect(list.body.data.items[0].memoryId).toBe(memoryId);
  });

  it('reminders: a normal capture does NOT create a reminder (#9)', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    const memoryId = await captureEncoded(auth, 'The deploy runbook lives in the wiki');

    // A capture with no intention + future time is NOT armed prospective and
    // creates no notification (#9). The #96 classifier now assigns the real type
    // (here `procedural` — a how-to/runbook), so the invariant this test protects
    // is "not prospective, no reminder", not "always episodic".
    const [mem] = await sql<{ type: string }[]>`
      SELECT type FROM memories WHERE id = ${memoryId}
    `;
    expect(mem?.type).not.toBe('prospective');

    const [count] = await sql<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM notifications WHERE memory_id = ${memoryId}
    `;
    expect(count?.n).toBe(0);
  });

  it('reminders: POST /notifications/:id/dismiss sets dismissed_at (#9)', async () => {
    const { accessToken, email } = await registerAndLogin();
    await forceDaytimeTz(email); // keep this out of the quiet-hours window (#116)
    const auth = `Bearer ${accessToken}`;

    // Create a delivered reminder via the worker, then dismiss it.
    await request(app)
      .post('/api/notifications/register-token')
      .set('Authorization', auth)
      .send({ token: `ExponentPushToken[${randomUUID()}]` });
    const capture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({
        text: 'remind me to stretch in 1 second',
        source: 'text',
        idempotencyKey: randomUUID(),
      });
    const memoryId: string = capture.body.data.memoryId;

    const deadline = Date.now() + 15000;
    let notifId: string | undefined;
    while (Date.now() < deadline) {
      const [row] = await sql<{ id: string; delivered_at: string | null }[]>`
        SELECT id, delivered_at FROM notifications WHERE memory_id = ${memoryId}
      `;
      if (row?.delivered_at) {
        notifId = row.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(notifId).toBeTruthy();

    const dismiss = await request(app)
      .post(`/api/notifications/${notifId}/dismiss`)
      .set('Authorization', auth);
    expect(dismiss.status).toBe(200);
    expect(dismiss.body.data.dismissedAt).toBeTruthy();

    const [row] = await sql<{ dismissed_at: string | null }[]>`
      SELECT dismissed_at FROM notifications WHERE id = ${notifId}
    `;
    expect(row?.dismissed_at).toBeTruthy();
  });

  it('rejects capture without a token (401)', async () => {
    const res = await request(app)
      .post('/api/memory/capture')
      .send({ text: 'no token here', source: 'text', idempotencyKey: randomUUID() });
    expect(res.status).toBe(401);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBeTruthy();
    expect(res.body.error.code).toBeTypeOf('string');
  });

  // ── Admin JWT hardening (#51): httpOnly refresh cookie ──────────────────────
  // The API additionally sets the refresh token as an httpOnly cookie for the
  // browser admin, while STILL returning tokens in the JSON body (mobile path).

  /** Pull all Set-Cookie header lines off a supertest response. */
  function setCookies(res: { headers: Record<string, string | string[] | undefined> }): string[] {
    const raw = res.headers['set-cookie'];
    if (!raw) return [];
    return Array.isArray(raw) ? raw : [raw];
  }

  it('login sets an httpOnly refreshToken cookie AND returns tokens in the body', async () => {
    const email = uniqueEmail();
    const password = 'super-secret-pw';
    await request(app).post('/api/auth/register').send({ email, password, displayName: 'Cookie User' });

    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    // Body tokens unchanged — mobile depends on this.
    expect(login.body.data.tokens.accessToken).toBeTypeOf('string');
    expect(login.body.data.tokens.refreshToken).toBeTypeOf('string');

    const cookie = setCookies(login).find((c) => c.startsWith('refreshToken='));
    expect(cookie).toBeTruthy();
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\/api\/auth/i);
    // Secure is gated to production; the test env is NODE_ENV=test → no Secure.
    expect(cookie).not.toMatch(/Secure/i);
  });

  it('refresh works via the httpOnly cookie (browser admin path)', async () => {
    const email = uniqueEmail();
    const password = 'super-secret-pw';
    await request(app).post('/api/auth/register').send({ email, password, displayName: 'Cookie User' });

    // supertest.agent persists cookies across requests like a browser.
    const agent = request.agent(app);
    const login = await agent.post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);

    // No body — the cookie carries the refresh token.
    const refreshed = await agent.post('/api/auth/refresh').send({});
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.ok).toBe(true);
    expect(refreshed.body.data.tokens.accessToken).toBeTypeOf('string');
    // Rotation re-sets the cookie.
    const cookie = setCookies(refreshed).find((c) => c.startsWith('refreshToken='));
    expect(cookie).toMatch(/HttpOnly/i);
  });

  it('refresh still works via the JSON body (mobile path — no cookie)', async () => {
    const email = uniqueEmail();
    const password = 'super-secret-pw';
    await request(app).post('/api/auth/register').send({ email, password, displayName: 'Mobile User' });

    const login = await request(app).post('/api/auth/login').send({ email, password });
    const refreshToken: string = login.body.data.tokens.refreshToken;

    // Bare `request` (not an agent) carries no cookie → body token is used.
    const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.ok).toBe(true);
    expect(refreshed.body.data.tokens.accessToken).toBeTypeOf('string');
  });

  it('refresh with neither cookie nor body token → 401', async () => {
    const res = await request(app).post('/api/auth/refresh').send({});
    expect(res.status).toBe(401);
    expect(res.body.ok).toBe(false);
  });

  it('logout clears the refresh cookie', async () => {
    const email = uniqueEmail();
    const password = 'super-secret-pw';
    await request(app).post('/api/auth/register').send({ email, password, displayName: 'Cookie User' });

    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email, password });

    const logout = await agent.post('/api/auth/logout').send({});
    expect(logout.status).toBe(200);
    const cookie = setCookies(logout).find((c) => c.startsWith('refreshToken='));
    expect(cookie).toBeTruthy();
    // clearCookie emits an expired cookie (epoch / Max-Age=0).
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
  });

  it('isolates memories per user (list is owner-scoped)', async () => {
    const a = await registerAndLogin();
    const b = await registerAndLogin();

    await request(app)
      .post('/api/memory/capture')
      .set('Authorization', `Bearer ${a.accessToken}`)
      .send({ text: 'a-only memory', source: 'text', idempotencyKey: randomUUID() });

    const listB = await request(app)
      .get('/api/memory')
      .set('Authorization', `Bearer ${b.accessToken}`);
    expect(listB.status).toBe(200);
    expect(listB.body.data.items.length).toBe(0);
  });

  it('privacy: private memories are never included in LLM answer contexts (§ 13.7)', async () => {
    const { accessToken } = await registerAndLogin();
    const auth = `Bearer ${accessToken}`;

    // Capture an identical-text public memory and a private memory.
    // Fake embeddings are hash-based: same text → same vector → same ANN score.
    const sharedText = 'The secret ingredient is love';
    const publicId = await captureEncoded(auth, sharedText);
    // Private memory with the exact same text so it would be retrieved by ANN.
    const privateCapture = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text: sharedText, source: 'text', idempotencyKey: randomUUID(), isPrivate: true });
    expect(privateCapture.status).toBe(202);
    const privateId: string = privateCapture.body.data.memoryId;

    // Wait for the private memory to be encoded too.
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const [row] = await sql<{ encode_state: string }[]>`
        SELECT encode_state FROM memories WHERE id = ${privateId}
      `;
      if (row?.encode_state === 'encoded') break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Ask with the same text — both memories should match ANN.
    const ask = await request(app)
      .post('/api/memory/ask')
      .set('Authorization', auth)
      .send({ query: sharedText });
    expect(ask.status).toBe(200);

    const { answer, citations } = ask.body.data;
    const citedIds: string[] = citations.map((c: { memory: { id: string } }) => c.memory.id);

    // The public memory should be cited (it was the LLM's context).
    expect(citedIds).toContain(publicId);

    // The private memory ID must never appear in citations (it was stripped from
    // the LLM context — the model never saw its text).
    expect(citedIds).not.toContain(privateId);

    // The FakeLlmProvider echoes all context texts in the answer.
    // The private memory's text must not appear in the answer because it was
    // never passed to the LLM. Both memories have the same text in this test,
    // but only the public one's id appears in citations — that's the provable
    // invariant. If private memories were sent, the fake LLM would return both ids.
    expect(answer).toBeTypeOf('string');

    // Verify the DB row itself stores isPrivate=true for the private memory.
    const [row] = await sql<{ is_private: boolean }[]>`
      SELECT is_private FROM memories WHERE id = ${privateId}
    `;
    expect(row?.is_private).toBe(true);
  });
});
