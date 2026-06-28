import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Filtering of GET /api/memory (#56 — admin memory search + filter). Builds on
 * the cursor pagination from #52: the list endpoint now accepts optional
 * `q`/`tier`/`type` browse filters that compose as AND and reset against the
 * filtered result set.
 *
 *   - `?q=`     free-text ILIKE over rawText OR summary (criterion 1)
 *   - `?tier=`  exact tier match (criterion 2)
 *   - `?type=`  exact type match (criterion 3)
 *   - combined  text AND tier AND type (criterion 4)
 *   - composes with pagination (limit + nextCursor)
 *
 * Capture writes only `episodic`/`text` rows with a `tierForHeat(...)`-derived
 * tier, so we seed the differing tier/type/summary directly via SQL (the public
 * API can't set them yet) and assert through the HTTP endpoint.
 *
 * Same DB gating as the other integration suites: when DATABASE_URL is unset or
 * the server is unreachable the suite skips so `pnpm test` stays green.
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

describe.skipIf(!dbReachable)('GET /api/memory — search + filter (#56)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let db: typeof import('../src/db/client.js')['db'];
  let memories: typeof import('../src/db/schema.js')['memories'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    const schemaMod = await import('../src/db/schema.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    db = clientMod.db;
    memories = schemaMod.memories;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerAndLogin(): Promise<{ auth: string; userId: string }> {
    const email = `user-${randomUUID()}@test.thebrain.local`;
    const password = 'super-secret-pw';
    await request(app)
      .post('/api/auth/register')
      .send({ email, password, displayName: 'Filter User' });
    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    return {
      auth: `Bearer ${login.body.data.tokens.accessToken as string}`,
      userId: login.body.data.user.id as string,
    };
  }

  /**
   * Insert a memory row with explicit text/summary/tier/type/heat. We go
   * straight to SQL because capture can only mint episodic/text rows; the
   * filter axes need rows that differ on tier and type. `heat` drives the
   * hottest-first ordering used by pagination assertions.
   */
  async function seed(
    userId: string,
    opts: {
      rawText: string;
      summary?: string | null;
      tier: string;
      type: string;
      heat: number;
    },
  ): Promise<void> {
    const now = new Date();
    await db.insert(memories).values({
      id: randomUUID(),
      userId,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: opts.type as any,
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: opts.rawText,
      text: opts.rawText,
      summary: opts.summary ?? null,
      heat: opts.heat,
      tier: opts.tier,
      salience: 0.6,
      confidence: 0.7,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      provenance: { origin: { source: 'text', at: now.toISOString() }, history: [] },
      typeAttrs: {},
      version: 1,
      isPrivate: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  it('?q= returns only rows whose rawText OR summary match (criterion 1)', async () => {
    const { auth, userId } = await registerAndLogin();
    await seed(userId, { rawText: 'dentist appointment friday', tier: 'hot', type: 'episodic', heat: 0.9 });
    await seed(userId, { rawText: 'buy milk', summary: 'grocery dentist run', tier: 'warm', type: 'episodic', heat: 0.7 });
    await seed(userId, { rawText: 'gym session', tier: 'cool', type: 'episodic', heat: 0.5 });

    const res = await request(app).get('/api/memory?q=dentist').set('Authorization', auth);
    expect(res.status).toBe(200);
    const texts = res.body.data.items.map((m: { rawText: string }) => m.rawText);
    // matches rawText ("dentist appointment…") and summary ("…dentist run")
    expect(texts.sort()).toEqual(['buy milk', 'dentist appointment friday']);
  });

  it('?tier= filters by tier (criterion 2)', async () => {
    const { auth, userId } = await registerAndLogin();
    await seed(userId, { rawText: 'a', tier: 'hot', type: 'episodic', heat: 0.9 });
    await seed(userId, { rawText: 'b', tier: 'warm', type: 'episodic', heat: 0.7 });
    await seed(userId, { rawText: 'c', tier: 'hot', type: 'semantic', heat: 0.85 });

    const res = await request(app).get('/api/memory?tier=hot').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.items.length).toBe(2);
    expect(res.body.data.items.every((m: { tier: string }) => m.tier === 'hot')).toBe(true);
  });

  it('?type= filters by type (criterion 3)', async () => {
    const { auth, userId } = await registerAndLogin();
    await seed(userId, { rawText: 'a', tier: 'hot', type: 'episodic', heat: 0.9 });
    await seed(userId, { rawText: 'b', tier: 'warm', type: 'semantic', heat: 0.7 });
    await seed(userId, { rawText: 'c', tier: 'cool', type: 'semantic', heat: 0.5 });

    const res = await request(app).get('/api/memory?type=semantic').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.items.length).toBe(2);
    expect(res.body.data.items.every((m: { type: string }) => m.type === 'semantic')).toBe(true);
  });

  it('combined ?q=&tier=&type= composes as AND (criterion 4)', async () => {
    const { auth, userId } = await registerAndLogin();
    // Only this row satisfies all three axes.
    await seed(userId, { rawText: 'project alpha kickoff', tier: 'hot', type: 'semantic', heat: 0.95 });
    // Each of these misses exactly one axis.
    await seed(userId, { rawText: 'project alpha kickoff', tier: 'warm', type: 'semantic', heat: 0.7 }); // wrong tier
    await seed(userId, { rawText: 'project alpha kickoff', tier: 'hot', type: 'episodic', heat: 0.9 }); // wrong type
    await seed(userId, { rawText: 'unrelated note', tier: 'hot', type: 'semantic', heat: 0.92 }); // wrong text

    const res = await request(app)
      .get('/api/memory?q=alpha&tier=hot&type=semantic')
      .set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.items.length).toBe(1);
    expect(res.body.data.items[0].rawText).toBe('project alpha kickoff');
    expect(res.body.data.items[0].tier).toBe('hot');
    expect(res.body.data.items[0].type).toBe('semantic');
  });

  it('filters compose with pagination (limit + nextCursor) over the filtered set', async () => {
    const { auth, userId } = await registerAndLogin();
    // 25 matching rows (tier=hot) plus 5 non-matching that must never appear.
    for (let i = 0; i < 25; i++) {
      await seed(userId, { rawText: `match ${i}`, tier: 'hot', type: 'episodic', heat: 0.9 - i * 0.001 });
    }
    for (let i = 0; i < 5; i++) {
      await seed(userId, { rawText: `other ${i}`, tier: 'cool', type: 'episodic', heat: 0.5 });
    }

    const page1 = await request(app)
      .get('/api/memory?tier=hot&limit=20')
      .set('Authorization', auth);
    expect(page1.status).toBe(200);
    expect(page1.body.data.items.length).toBe(20);
    expect(page1.body.data.nextCursor).toBe('20');
    expect(page1.body.data.items.every((m: { tier: string }) => m.tier === 'hot')).toBe(true);

    const page2 = await request(app)
      .get('/api/memory?tier=hot&limit=20&cursor=20')
      .set('Authorization', auth);
    expect(page2.status).toBe(200);
    // 25 matching → second page has the remaining 5 and ends the filtered list.
    expect(page2.body.data.items.length).toBe(5);
    expect(page2.body.data.nextCursor).toBeNull();
    expect(page2.body.data.items.every((m: { tier: string }) => m.tier === 'hot')).toBe(true);
  });
});
