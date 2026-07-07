import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Memory } from '@thebrain/types';

/**
 * Persisted ask conversations (§05.9 follow-on, #265) — ask threads survive the
 * client session. Each answered ask that carries a `sessionId` appends the
 * question + answer turns to a durable, owner-scoped conversation; a follow-up
 * ask with EMPTY client history but a known session hydrates the server copy of
 * the thread before the trim; list/detail endpoints are owner-scoped (M8).
 *
 * The persist is fire-and-forget off the response path, so the write-path tests
 * POLL the `conversations`/`conversation_turns` tables (the answer returns before
 * the insert lands). Memories are SEEDED via the repository with an EXPLICIT
 * shared embedding vector so retrieval is deterministic (mirrors #259's suite).
 *
 * Gated on a reachable Postgres: when DATABASE_URL is unset/unreachable the whole
 * suite skips so `pnpm test` stays green. Vitest globalSetup created the `*_test`
 * DB and applied migrations (including 0023's conversations/conversation_turns).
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

interface ConversationRow {
  id: string;
  user_id: string;
  session_id: string;
  status: string;
  last_turn_at: Date;
}
interface TurnRow {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  cited_memory_ids: string[];
  confidence_band: string | null;
  created_at: Date;
}

describe.skipIf(!dbReachable)('persisted ask conversations (§05.9, #265)', () => {
  let sql: typeof import('../src/db/client.js')['sql'];
  let memoryService: typeof import('../src/modules/memory/memory.service.js')['memoryService'];
  let memoryRepository: typeof import('../src/modules/memory/memory.repository.js')['memoryRepository'];
  let getEmbeddingProvider: typeof import('../src/modules/memory/embedding/index.js')['getEmbeddingProvider'];
  let owner: string;

  beforeEach(async () => {
    const clientMod = await import('../src/db/client.js');
    const serviceMod = await import('../src/modules/memory/memory.service.js');
    const repoMod = await import('../src/modules/memory/memory.repository.js');
    const embedMod = await import('../src/modules/memory/embedding/index.js');
    sql = clientMod.sql;
    memoryService = serviceMod.memoryService;
    memoryRepository = repoMod.memoryRepository;
    getEmbeddingProvider = embedMod.getEmbeddingProvider;
    await sql`TRUNCATE TABLE conversation_turns, conversations, recall_coactivation, refresh_tokens, notifications, device_tokens, memories, users RESTART IDENTITY CASCADE`;
    owner = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${owner}, ${`u-${owner}@test.local`}, 'Conversation User', 'x')`;
  });

  afterAll(async () => {
    const { stopEncodeQueue } = await import('../src/modules/memory/encode-queue.js');
    await stopEncodeQueue();
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
  });

  /** A minimal encoded, active semantic memory with the given text. */
  function makeMemory(userId: string, text: string): Memory {
    const now = new Date().toISOString();
    return {
      id: randomUUID(),
      userId,
      type: 'semantic',
      status: 'active',
      encodeState: 'encoded',
      source: 'text',
      rawText: text,
      text,
      summary: text,
      heat: 0.5,
      tier: 'cool',
      salience: 0.5,
      confidence: 0.8,
      accessCount: 0,
      entities: [],
      tags: [],
      links: [],
      rawRef: null,
      ttlAt: null,
      deletedAt: null,
      provenance: { origin: { source: 'text', at: now }, history: [] },
      typeAttrs: {},
      version: 1,
      isPrivate: false,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      heatAt: null,
      tierChangedAt: null,
    };
  }

  /** Seed `text` as an active memory whose embedding is set EXPLICITLY to `vector`. */
  async function seedWithVector(userId: string, text: string, vector: number[]): Promise<string> {
    const m = makeMemory(userId, text);
    await memoryRepository.insert(m, randomUUID());
    await memoryRepository.setEmbedding(m.id, vector);
    return m.id;
  }

  /** Poll for the session's conversation (the persist is fire-and-forget). */
  async function waitForConversation(sessionId: string): Promise<ConversationRow | null> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows = await sql<ConversationRow[]>`
        SELECT id, user_id, session_id, status, last_turn_at
        FROM conversations WHERE session_id = ${sessionId}`;
      if (rows.length > 0) return rows[0]!;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  /** Poll until the session's conversation has at least `n` turns. */
  async function waitForTurns(conversationId: string, n: number): Promise<TurnRow[]> {
    const deadline = Date.now() + 5000;
    let rows: TurnRow[] = [];
    while (Date.now() < deadline) {
      rows = await sql<TurnRow[]>`
        SELECT id, conversation_id, role, content, cited_memory_ids, confidence_band, created_at
        FROM conversation_turns WHERE conversation_id = ${conversationId}
        ORDER BY created_at ASC, id ASC`;
      if (rows.length >= n) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return rows;
  }

  it('AC1: two asks sharing a sessionId → one conversation, four turns, citations + band recorded', async () => {
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);
    // Two rows sharing text + vector so both are cited (≥2 citations).
    const idA = await seedWithVector(owner, query, queryVec!);
    const idB = await seedWithVector(owner, query, queryVec!);

    const sessionId = randomUUID();
    const r1 = await memoryService.ask(owner, { query, limit: 8, sessionId });
    expect(r1.citations.length).toBeGreaterThanOrEqual(2);

    const conv = await waitForConversation(sessionId);
    expect(conv).not.toBeNull();
    expect(conv!.user_id).toBe(owner);
    expect(conv!.session_id).toBe(sessionId);

    // Wait for the first exchange's two turns before the second ask, so the
    // ordering is deterministic and the append is confirmed on the same thread.
    await waitForTurns(conv!.id, 2);

    // Second ask on the SAME session. Reuse the matching query so it also grounds
    // in the seeded rows (a follow-up whose vector matches) → a second answered
    // exchange, giving the thread its full four turns.
    const r2 = await memoryService.ask(owner, { query, limit: 8, sessionId });
    expect(r2.citations.length).toBeGreaterThanOrEqual(1);

    // Exactly ONE conversation for the shared session.
    const convs = await sql<ConversationRow[]>`SELECT id FROM conversations WHERE session_id = ${sessionId}`;
    expect(convs).toHaveLength(1);

    const turns = await waitForTurns(conv!.id, 4);
    expect(turns).toHaveLength(4);
    // Order: user, assistant, user, assistant.
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    // The first assistant turn recorded the cited ids + a confidence band.
    const firstAssistant = turns[1]!;
    expect([...firstAssistant.cited_memory_ids].sort()).toEqual([idA, idB].sort());
    expect(firstAssistant.confidence_band).not.toBeNull();
    // User turns carry no citations.
    expect(turns[0]!.cited_memory_ids).toEqual([]);
    expect(turns[0]!.confidence_band).toBeNull();
  });

  it('AC2: a follow-up ask with EMPTY client history but known sessionId hydrates server-side context', async () => {
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);
    await seedWithVector(owner, query, queryVec!);
    await seedWithVector(owner, query, queryVec!);

    const sessionId = randomUUID();
    // First ask persists the thread.
    await memoryService.ask(owner, { query, limit: 8, sessionId });
    const conv = await waitForConversation(sessionId);
    await waitForTurns(conv!.id, 2);

    // The hydration read path is what the service consults for a follow-up with
    // empty client history: assert the SERVER copy is returned (not the empty
    // client array), so the follow-up answers in context.
    const hydrated = await memoryRepository.getTurnsForSession(owner, sessionId);
    expect(hydrated.length).toBeGreaterThanOrEqual(2);
    expect(hydrated[0]!.role).toBe('user');
    expect(hydrated[0]!.content).toBe(query);

    // A follow-up with NO conversationHistory still answers (context hydrated).
    const followUp = await memoryService.ask(owner, {
      query: 'what was that allergy again?',
      limit: 8,
      sessionId,
    });
    expect(followUp.answer.length).toBeGreaterThan(0);

    // Another user's session id hydrates nothing (owner-scoped).
    const stranger = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${stranger}, ${`u-${stranger}@test.local`}, 'Stranger', 'x')`;
    const strangerHydrated = await memoryRepository.getTurnsForSession(stranger, sessionId);
    expect(strangerHydrated).toEqual([]);
  });

  it('AC3: persistence is off the response path — a persist failure never breaks the answer', async () => {
    // Simulate a persist failure by monkeypatching appendTurns to reject. The
    // answer must still return (fire-and-forget, error swallowed).
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);
    await seedWithVector(owner, query, queryVec!);
    await seedWithVector(owner, query, queryVec!);

    const original = memoryRepository.appendTurns.bind(memoryRepository);
    (memoryRepository as unknown as { appendTurns: (...a: unknown[]) => Promise<void> }).appendTurns = async () => {
      throw new Error('boom');
    };
    try {
      const res = await memoryService.ask(owner, { query, limit: 8, sessionId: randomUUID() });
      expect(res.answer.length).toBeGreaterThan(0);
      expect(res.citations.length).toBeGreaterThanOrEqual(2);
    } finally {
      (memoryRepository as unknown as { appendTurns: typeof original }).appendTurns = original;
    }
  });

  it('AC4 (M8): list/detail are owner-scoped — another user\'s conversation id → null (404)', async () => {
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);
    await seedWithVector(owner, query, queryVec!);
    await seedWithVector(owner, query, queryVec!);

    const sessionId = randomUUID();
    await memoryService.ask(owner, { query, limit: 8, sessionId });
    const conv = await waitForConversation(sessionId);
    await waitForTurns(conv!.id, 2);

    // The owner lists + reads their own thread.
    const page = await memoryService.listConversations(owner, 10);
    expect(page.items.map((c) => c.id)).toContain(conv!.id);
    const detail = await memoryService.getConversation(owner, conv!.id);
    expect(detail).not.toBeNull();
    expect(detail!.turns.length).toBeGreaterThanOrEqual(2);

    // A DIFFERENT user cannot see or fetch it.
    const stranger = randomUUID();
    await sql`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES (${stranger}, ${`u-${stranger}@test.local`}, 'Stranger', 'x')`;
    const strangerPage = await memoryService.listConversations(stranger, 10);
    expect(strangerPage.items).toEqual([]);
    const strangerDetail = await memoryService.getConversation(stranger, conv!.id);
    expect(strangerDetail).toBeNull();
  });

  it('AC5: soft-delete tombstones the thread; detail/list drop it; purge sweeps it past-retention', async () => {
    const { runPurge } = await import('../src/modules/memory/purge-queue.js');
    const query = 'Priya is allergic to peanuts';
    const [queryVec] = await getEmbeddingProvider().embed([query]);
    await seedWithVector(owner, query, queryVec!);
    await seedWithVector(owner, query, queryVec!);

    const sessionId = randomUUID();
    await memoryService.ask(owner, { query, limit: 8, sessionId });
    const conv = await waitForConversation(sessionId);
    await waitForTurns(conv!.id, 2);

    // Soft-delete → tombstoned, dropped from list + detail (§2.3).
    expect(await memoryService.deleteConversation(owner, conv!.id)).toBe(true);
    expect(await memoryService.getConversation(owner, conv!.id)).toBeNull();
    const page = await memoryService.listConversations(owner, 10);
    expect(page.items.map((c) => c.id)).not.toContain(conv!.id);
    // Repeat delete is a no-op (idempotent → false, maps to 404).
    expect(await memoryService.deleteConversation(owner, conv!.id)).toBe(false);

    // Backdate the tombstone past the 30-day window; the audited purge sweeps it.
    await sql`UPDATE conversations SET deleted_at = now() - interval '40 days' WHERE id = ${conv!.id}`;
    const summary = await runPurge({ now: new Date(), retentionDays: 30 });
    expect(summary.purgedConversationCount).toBeGreaterThanOrEqual(1);
    const remaining = await sql<{ id: string }[]>`SELECT id FROM conversations WHERE id = ${conv!.id}`;
    expect(remaining).toHaveLength(0);
    // Turns cascaded away with the parent.
    const turns = await sql<{ id: string }[]>`SELECT id FROM conversation_turns WHERE conversation_id = ${conv!.id}`;
    expect(turns).toHaveLength(0);
  });
});
