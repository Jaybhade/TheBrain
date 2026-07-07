import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

/**
 * Operator cross-user ask-conversation view — DB-backed API tests (#266, epic #90).
 *
 * The recall-quality debugging surface: a SUPERADMIN reads ANOTHER user's
 * persisted ask conversations (#265) — READ-ONLY and audited. Same sanctioned
 * §2.1 exception as the #253 memory browser, so the security properties are
 * asserted directly against real Postgres:
 *   (a) a SUPERADMIN can list/read ANOTHER user's conversations, and every access
 *       writes an admin_audit_log row (conversation_list_view / _detail_view);
 *   (b) an `admin` gets 403 (superadmin-only), and the denied access is NOT audited;
 *   (c) a plain `user` gets 403;
 *   (d) turns citing a PRIVATE memory come back redacted (content nulled,
 *       `redacted: true`, the cited id flagged) — the #253 fence policy (§2.2);
 *   (e) a foreign / tombstoned conversation id 404s (isolation intact, no leak).
 * DB-gated like the other integration suites.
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

describe.skipIf(!dbReachable)('admin cross-user conversation view (#266)', () => {
  let app: import('express').Express;
  let sql: typeof import('../src/db/client.js')['sql'];

  beforeEach(async () => {
    app = (await import('../src/app.js')).createApp();
    sql = (await import('../src/db/client.js')).sql;
    await sql`TRUNCATE TABLE admin_audit_log, conversation_turns, conversations, refresh_tokens, notifications, memory_entities, entities, memories, users RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  async function registerUser(): Promise<{ id: string; email: string; token: string }> {
    const email = `user-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: 'U' });
    expect(reg.status).toBe(201);
    return { id: reg.body.data.user.id, email, token: reg.body.data.tokens.accessToken };
  }

  /** Register, set `role` in the DB, then re-login so the JWT carries the role. */
  async function registerWithRole(role: 'admin' | 'superadmin'): Promise<{ id: string; email: string; token: string }> {
    const email = `${role}-${randomUUID()}@test.local`;
    const reg = await request(app).post('/api/auth/register').send({ email, password: 'super-secret-pw', displayName: role[0]!.toUpperCase() });
    const id = reg.body.data.user.id as string;
    await sql`UPDATE users SET role = ${role} WHERE id = ${id}`;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'super-secret-pw' });
    expect(login.status).toBe(200);
    return { id, email, token: login.body.data.tokens.accessToken };
  }

  async function insertMemory(userId: string, opts: { text?: string; isPrivate?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    const text = opts.text ?? 'a memory';
    await sql`
      INSERT INTO memories (id, user_id, type, status, encode_state, source, raw_text, text, summary, heat, tier, is_private)
      VALUES (${id}, ${userId}, 'episodic', 'active', 'encoded', 'text', ${text}, ${text}, ${text + ' summary'}, 0.5, 'cool', ${opts.isPrivate ?? false})`;
    return id;
  }

  /** Open a conversation and append one exchange (user + assistant turn). */
  async function insertConversation(
    userId: string,
    opts: {
      status?: string;
      question?: string;
      answer?: string;
      citedMemoryIds?: string[];
      confidenceBand?: string | null;
      lastTurnAt?: string;
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    const sessionId = randomUUID();
    const lastTurnAt = opts.lastTurnAt ?? new Date().toISOString();
    // Build a Postgres `uuid[]` literal that is well-formed even when empty
    // (`sql.array([], 'uuid')` emits a malformed empty-array literal).
    const citedLiteral = `{${(opts.citedMemoryIds ?? []).join(',')}}`;
    await sql`
      INSERT INTO conversations (id, user_id, session_id, status, created_at, last_turn_at)
      VALUES (${id}, ${userId}, ${sessionId}, ${opts.status ?? 'active'}, ${lastTurnAt}, ${lastTurnAt})`;
    await sql`
      INSERT INTO conversation_turns (id, conversation_id, role, content, cited_memory_ids, confidence_band, created_at)
      VALUES (${randomUUID()}, ${id}, 'user', ${opts.question ?? 'what did I say?'}, ${'{}'}::uuid[], ${null}, ${lastTurnAt})`;
    await sql`
      INSERT INTO conversation_turns (id, conversation_id, role, content, cited_memory_ids, confidence_band, created_at)
      VALUES (${randomUUID()}, ${id}, 'assistant', ${opts.answer ?? 'you said this'}, ${citedLiteral}::uuid[], ${opts.confidenceBand ?? 'answer'}, ${lastTurnAt})`;
    return id;
  }

  it('(a) superadmin lists another user\'s conversations and every access is audited', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    await insertConversation(target.id, { question: 'first thread' });
    await insertConversation(target.id, { question: 'second thread' });

    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${target.id}/conversations`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.userId).toBe(target.id);
    expect(res.body.data.conversations).toHaveLength(2);
    // Each summary carries its turn count (2 turns per exchange).
    expect(res.body.data.conversations[0].turnCount).toBe(2);

    const listAudit = await sql<{ actor_user_id: string; target_user_id: string; metadata: { returned: number } }[]>`
      SELECT actor_user_id, target_user_id, metadata FROM admin_audit_log WHERE action = 'conversation_list_view'`;
    expect(listAudit).toHaveLength(1);
    expect(listAudit[0]!.actor_user_id).toBe(superadmin.id);
    expect(listAudit[0]!.target_user_id).toBe(target.id);
    expect(listAudit[0]!.metadata.returned).toBe(2);
  });

  it('(a) superadmin reads a single conversation transcript, audited (conversation_detail_view)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const cited = await insertMemory(target.id, { text: 'cited note' });
    const convId = await insertConversation(target.id, {
      question: 'what is x?', answer: 'x is y', citedMemoryIds: [cited], confidenceBand: 'answer',
    });

    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${target.id}/conversations/${convId}`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(convId);
    expect(res.body.data.turns).toHaveLength(2);
    const assistant = res.body.data.turns.find((t: { role: string }) => t.role === 'assistant');
    expect(assistant.content).toBe('x is y');
    expect(assistant.redacted).toBe(false);
    expect(assistant.confidenceBand).toBe('answer');
    expect(assistant.citedMemories).toEqual([{ id: cited, redacted: false }]);

    const detailAudit = await sql<{ actor_user_id: string; target_user_id: string; target_ref: string; metadata: { conversationId: string } }[]>`
      SELECT actor_user_id, target_user_id, target_ref, metadata FROM admin_audit_log WHERE action = 'conversation_detail_view'`;
    expect(detailAudit).toHaveLength(1);
    expect(detailAudit[0]!.actor_user_id).toBe(superadmin.id);
    expect(detailAudit[0]!.target_user_id).toBe(target.id);
    expect(detailAudit[0]!.target_ref).toBe(convId);
    expect(detailAudit[0]!.metadata.conversationId).toBe(convId);
  });

  it('(d) a turn citing a PRIVATE memory is redacted — content dropped, flagged, NOT leaked', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const privateMem = await insertMemory(target.id, { text: 'my secret diary', isPrivate: true });
    const convId = await insertConversation(target.id, {
      question: 'tell me the secret',
      answer: 'the secret derived from a private memory',
      citedMemoryIds: [privateMem],
      confidenceBand: 'answer',
    });

    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${target.id}/conversations/${convId}`).set(auth);
    expect(res.status).toBe(200);
    const assistant = res.body.data.turns.find((t: { role: string }) => t.role === 'assistant');
    expect(assistant.redacted).toBe(true);
    expect(assistant.content).toBeNull();
    // The cited private memory is flagged so the UI labels it (never links content).
    expect(assistant.citedMemories).toEqual([{ id: privateMem, redacted: true }]);
    // The private-derived content never appears anywhere in the serialized response.
    expect(JSON.stringify(res.body)).not.toContain('derived from a private memory');

    // The detail read is still audited, recording how many turns were redacted.
    const [audit] = await sql<{ metadata: { redactedTurns: number } }[]>`
      SELECT metadata FROM admin_audit_log WHERE action = 'conversation_detail_view'`;
    expect(audit!.metadata.redactedTurns).toBe(1);
  });

  it('(b) an admin (not superadmin) gets 403 on both endpoints, and no access is audited', async () => {
    const admin = await registerWithRole('admin');
    const target = await registerUser();
    const convId = await insertConversation(target.id);

    const auth = { Authorization: `Bearer ${admin.token}` };
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations`).set(auth)).status).toBe(403);
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations/${convId}`).set(auth)).status).toBe(403);

    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action IN ('conversation_list_view', 'conversation_detail_view')`;
    expect(n).toBe(0);
  });

  it('(c) a plain user gets 403 on both endpoints', async () => {
    const user = await registerUser();
    const target = await registerUser();
    const convId = await insertConversation(target.id);

    const auth = { Authorization: `Bearer ${user.token}` };
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations`).set(auth)).status).toBe(403);
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations/${convId}`).set(auth)).status).toBe(403);
  });

  it('(e) a foreign / tombstoned / unknown conversation 404s (isolation intact, no leak)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const target = await registerUser();
    const other = await registerUser();
    const auth = { Authorization: `Bearer ${superadmin.token}` };

    // A conversation owned by a DIFFERENT user, read under `target`, 404s.
    const othersConv = await insertConversation(other.id);
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations/${othersConv}`).set(auth)).status).toBe(404);

    // A tombstoned thread 404s (excluded, like the owner-facing view).
    const tombstoned = await insertConversation(target.id, { status: 'tombstoned' });
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations/${tombstoned}`).set(auth)).status).toBe(404);

    // An unknown id 404s.
    expect((await request(app).get(`/api/admin/users/${target.id}/conversations/${randomUUID()}`).set(auth)).status).toBe(404);
  });

  it('404s the cross-user list for a non-existent target user (no audit row)', async () => {
    const superadmin = await registerWithRole('superadmin');
    const auth = { Authorization: `Bearer ${superadmin.token}` };
    const res = await request(app).get(`/api/admin/users/${randomUUID()}/conversations`).set(auth);
    expect(res.status).toBe(404);
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'conversation_list_view'`;
    expect(n).toBe(0);
  });
});
