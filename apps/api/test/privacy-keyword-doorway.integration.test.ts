import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';

/**
 * Privacy fence — the keyword/FTS doorway stays open for private memories
 * (#112, ADR-0003 AC: "Private memories remain findable via the keyword/FTS
 * doorway"). A private memory is excluded from third-party embedding (proven in
 * the pure `privacy-fence.test.ts`), so it may have no ANN vector — but it must
 * still be retrievable by keyword. This exercises the repository keyword read
 * (`search`) against the `*_test` DB to prove privacy never means "lost".
 *
 * Hermetic, same DB gate as the other integration suites (skips when no DB).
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

describe.skipIf(!dbReachable)('privacy fence — private memories stay findable by keyword (#112)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];
  let db: typeof import('../src/db/client.js')['db'];
  let memories: typeof import('../src/db/schema.js')['memories'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];

  beforeEach(async () => {
    const appMod = await import('../src/app.js');
    const clientMod = await import('../src/db/client.js');
    const schemaMod = await import('../src/db/schema.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    app = appMod.createApp();
    sql = clientMod.sql;
    db = clientMod.db;
    memories = schemaMod.memories;
    memoryRepository = repoMod.memoryRepository;
    await sql`TRUNCATE TABLE refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerAndLogin() {
    const email = `priv-${randomUUID()}@test.thebrain.local`;
    const password = 'super-secret-pw';
    await request(app).post('/api/auth/register').send({ email, password, displayName: 'Priv User' });
    const login = await request(app).post('/api/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    return `Bearer ${login.body.data.tokens.accessToken as string}`;
  }

  it('a private memory is returned by the keyword doorway (search), scoped to its owner', async () => {
    const auth = await registerAndLogin();
    const needle = `zephyr-${randomUUID().slice(0, 8)}`;

    const res = await request(app)
      .post('/api/memory/capture')
      .set('Authorization', auth)
      .send({ text: `a private note about ${needle}`, source: 'text', isPrivate: true, idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    const id = res.body.data.memoryId as string;

    // Derive the owner from the persisted row (no assumption about auth payload shape).
    const [row] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
    const userId = row!.userId;

    // The keyword/FTS doorway (#79) must surface the private memory — privacy
    // excludes it from THIRD-PARTY embedding, not from the user's own recall.
    const hits = await memoryRepository.search(userId, needle, 10);
    const found = hits.find((m) => m.id === id);
    expect(found).toBeDefined();
    expect(found!.isPrivate).toBe(true);
  });
});
