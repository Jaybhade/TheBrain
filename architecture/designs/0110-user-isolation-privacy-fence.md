# Design — Privacy foundations: user-isolation invariant + the encoder privacy fence

**Branch:** `fix/110-enforce-user-isolation-invariant`
**Implements:** [#110](https://github.com/Jaybhade/TheBrain/issues/110) (isolation invariant) · [#112](https://github.com/Jaybhade/TheBrain/issues/112) (privacy fence for embedding/summarize)
**Authority:** [ADR-0003 — Privacy foundations](../decisions/0003-privacy-foundations.md)
**Status:** Implemented — merged to `main` in `df4b546`
**Date:** 2026-07-01

---

## 1. Summary

This change turns two privacy guarantees from _conventions a future author could forget_
into _structural properties the compiler and the query engine enforce_:

1. **User isolation.** Every repository read now takes `userId` as a required argument and
   pushes it into the SQL `WHERE` clause. A cross-user read is impossible to _express_
   (omitting `userId` is a compile error) and impossible to _return_ (the owner predicate
   lives in the query, not in an `if (row.userId !== caller)` a caller might skip).

2. **The encoder privacy fence.** A _private_ memory's text never reaches a third-party
   API. The encoder's three off-box steps — LLM summarize (#97), entity/tag extraction
   (#98), and embedding — each route through a single choke point that drops to a
   local/no-op path when the provider is third-party. Private memories stay recallable
   through the in-Postgres keyword/FTS doorway (#79) instead of vector search.

Both are **trust invariants** that must hold from the first real user, so per ADR-0003 they
are _not_ gated on the Phase 0 exit (#73) — they depend on nothing in the Phase 1 DAG.

---

## 2. Motivation

§03.8 of the architecture makes user isolation a **correctness** invariant ("every store
query carries `user_id`"), and §11/§12 make "never lose / never expose a memory"
load-bearing. Before this change, two gaps existed:

- **Isolation by convention.** `MemoryRepository.findById(id)` and `getEmbedding(id)` were
  unscoped by-id lookups. The service layer compensated with a post-hoc check
  (`if (memory.userId !== userId) return null`), but nothing stopped a _new_ repository
  method — or a new caller of an existing one — from reading another user's row. The guard
  lived in the caller's discipline, not in the type system or the query.

- **The embedding privacy gap.** Recall already strips private memories from the LLM
  _answer_ context (the `publicHits` filter in `memory.service.ts`, §13.7). But the encode
  path embedded **every** memory — including private ones — through whatever provider was
  configured, which in production is a third party (OpenAI / Voyage). #97 then added a
  summarize stage, and #98 an entity/tag extraction stage, that each send text to a
  third-party LLM as well. All three are off-box egress of private text: a privacy-fence
  gap that had to close _before_ any real private data exists.

---

## 3. Goals / Non-goals

### Goals

- Make `userId` a **mandatory, type-enforced predicate** on every repository read.
- Prove a cross-user read is neither expressible (compile-time) nor returnable (runtime).
- Route all encoder off-box steps (summarize, extract, embed) through a single privacy choke point.
- Prove a third-party provider can **never** be called with a private memory's text.
- Keep private memories **findable** via the keyword/FTS doorway despite having no vector.

### Non-goals (explicitly deferred)

- **Local embedding model.** Until one is wired (Phase 2 vault, #21), a private memory has
  _no_ vector and loses semantic recall. This is the accepted trade-off in ADR-0003 §RQ1:
  never trade privacy for recall quality.
- **Envelope encryption / vault tier / crypto-shred** — Phase 2, epic #21.
- **Soft-delete tombstone + purge job** — separate ticket #111, already landed on `main`
  (commit `e73058c`); not part of this branch.

---

## 4. Design

### 4.1 The user-isolation invariant (#110)

**Principle:** scoping is _structural_, not a convention. The owner predicate is in the
query, and the `userId` argument is required by type.

`apps/api/src/modules/memory/memory.repository.ts`:

```ts
// before — unscoped by-id lookup; caller had to remember to check ownership
async findById(id: string): Promise<Memory | null>

// after — userId is REQUIRED and is part of the predicate
async findById(userId: string, id: string): Promise<Memory | null> {
  const [row] = await db
    .select()
    .from(memories)
    .where(and(eq(memories.userId, userId), eq(memories.id, id)))
    .limit(1);
  return row ? toMemory(row) : null;
}
```

`getEmbedding(userId, id)` is hardened the same way. A row owned by another user resolves
to `null` even when the caller knows its exact id — the read can never hand it back.

The service layer simplifies accordingly — the post-hoc ownership check is now redundant
because the repository already filtered structurally:

```ts
// memory.service.ts — getById
const memory = await memoryRepository.findById(userId, id);
if (!memory) return null; // was: if (!memory || memory.userId !== userId)
```

#### Threading the owner through async workers

The catch with structural scoping: the **async workers** (encode, voice-encode, reminder)
read the row _after_ the request has returned, so they no longer have a request context to
derive `userId` from. The owner therefore travels **in the job payload**:

```ts
interface EncodeJob {
  memoryId: string;
  userId: string;
}
interface VoiceEncodeJob {
  memoryId: string;
  audioPath: string;
  userId: string;
}
```

- `memory.controller.ts` captures `const owner = userId(req)` and passes it to
  `enqueueEncode(memoryId, owner)` / `enqueueVoiceEncode(memoryId, path, owner)`.
- The reminder worker already had `userId` in scope (`scheduleReminder(memoryId, userId, …)`)
  and now uses `findById(userId, memoryId)` instead of an unscoped lookup.

Result: **every** row read in the codebase — request path _and_ background workers — is
owner-scoped, with no unscoped `findById` remaining.

### 4.2 The encoder privacy fence (#112)

**Principle:** a single choke point per off-box step, keyed on a provider capability flag.

Both provider interfaces gain a `readonly isThirdParty: boolean`:

```ts
interface EmbeddingProvider {
  readonly isThirdParty: boolean; /* … */
}
interface LlmProvider {
  readonly isThirdParty: boolean; /* … */
}
```

- OpenAI / Voyage / Claude providers set `isThirdParty = true` (text leaves the box).
- The deterministic in-process **fakes** set `isThirdParty = false` (network-free; safe for
  private memories).

The encoder's three off-box steps each route through a guarded function in `encode-queue.ts`:

```ts
export async function embedForEncode(provider, { isPrivate, text }) {
  if (isPrivate && provider.isThirdParty) {
    logger.info({ event: 'privacy.embedding-skipped' }, '…privacy fence #112');
    return null; // no vector persisted; FTS doorway carries recall
  }
  const [vector] = await provider.embed([text]);
  return vector ?? null;
}

export async function summarizeForEncode(provider, { isPrivate, text }) {
  if (isPrivate && provider.isThirdParty) {
    logger.info({ event: 'privacy.summarize-skipped' }, '…privacy fence #112');
    return text; // raw text is its own summary; never leaves the box
  }
  return provider.summarize(text);
}

export async function extractForEncode(provider, { isPrivate, text }) {
  if (isPrivate && provider.isThirdParty) {
    logger.info({ event: 'privacy.extraction-skipped' }, '…privacy fence #112');
    return { entities: [], tags: [] }; // no graph entities/tags; text still in the FTS doorway
  }
  return provider.extract(text);
}
```

`summarizeAndEmbed(memoryId, text, isPrivate)` and `extractEntitiesAndTags(memoryId, text,
isPrivate)` now thread `isPrivate` through their calls. When a private memory is fenced,
`summarizeForEncode` returns the raw text (so the FTS source field #79 is still populated),
`extractForEncode` returns empty entities/tags, and `embedForEncode` returns `null` (no
vector). The `{ embedded }` observability return becomes `vector !== null`, so a fenced
encode reports `embedded: false` — the same signal as a content-hash cache hit.

These functions are **exported** specifically so the regression test can assert the
third-party provider's `embed` / `summarize` / `extract` is never invoked with private text.

### 4.3 Why private memories are still findable

A private memory has no ANN vector, but the **keyword/FTS doorway (#79)** reads from a
Postgres column that never leaves the database. Recall over that doorway is owner-scoped
(`search(userId, …)`), so a private memory is:

- **excluded** from third-party embedding and summarize (egress prevented), and
- **included** in the owner's own keyword recall (privacy ≠ "lost").

When a local embedder lands (Phase 2), private rows can be embedded in-process and regain
semantic recall — ADR-0003's documented revisit trigger.

---

## 5. Data flow

### Capture → encode (private memory, third-party provider configured)

```
POST /capture { text, isPrivate: true }
  └─ controller: owner = userId(req)
  └─ service.capture(owner, body)          → durable write only (ACK < 400ms)
  └─ 202 ACK
  └─ enqueueEncode(memoryId, owner)         → pg-boss job { memoryId, userId }
        worker: runEncode(memoryId, userId)
          └─ findById(userId, memoryId)     ← owner-scoped read
          └─ summarizeAndEmbed(id, text, isPrivate=true)
                ├─ summarizeForEncode(llm, …)   → FENCED → returns raw text
                └─ embedForEncode(embedder, …)  → FENCED → returns null (no vector)
          └─ extractEntitiesAndTags(id, text, isPrivate=true)
                └─ extractForEncode(llm, …)     → FENCED → returns no entities/tags
        result: row recallable via keyword/FTS only; no third-party egress
```

For a **public** memory, or with a **local (fake)** provider, both steps run normally and a
vector is persisted.

---

## 6. Testing strategy

Three test suites, layered by what they prove and what they cost:

| Suite                                              | Kind                         | Proves                                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `memory/privacy-fence.test.ts`                     | **Pure** (no DB, no network) | Spy providers record every text they receive. A third-party `embed`/`summarize`/`extract` is **never called** with a private memory's text; a public memory and a local provider behave normally.      |
| `test/user-isolation.integration.test.ts`          | **Integration** (test DB)    | Over a 2-user fixture: `findById`/`getEmbedding` return the row to its owner but `null` across users. Plus a **compile-time** assertion (`@ts-expect-error`) that an id-only read does not type-check. |
| `test/privacy-keyword-doorway.integration.test.ts` | **Integration** (test DB)    | A private memory captured via the HTTP API is still returned by the owner-scoped keyword doorway (`search`) — privacy never means "lost".                                                              |

The compile-time half of the invariant is the key novelty: the test declares (but never
invokes) a closure containing `await memoryRepository.findById('id-only')` annotated with
`@ts-expect-error`. If a future refactor lets a read drop its `userId`, `tsc`
(`pnpm type-check`) fails on the now-unused directive — the leak is caught at build time,
not in production.

Both integration suites are **hermetic** and gated on DB reachability: when `DATABASE_URL`
is unset/unreachable they `describe.skipIf` out, so `pnpm test` stays green where no DB is
present.

---

## 7. Alternatives considered

| Option                                            | Why rejected                                                                                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Keep per-method `userId` checks (status quo)      | A new method silently forgets the predicate — no structural guarantee. Type + query enforcement is the cheapest, strongest correctness win.                                    |
| Embed private memories with a **local** model now | No local embedder is wired; adding one is Phase 2 (#21). Exclude from third-party embedding; FTS recall in the interim.                                                        |
| Encrypt private text before embedding             | Doesn't help — a third party still receives ciphertext it could correlate; and the semantic vector would be meaningless. Out of scope vs. the envelope-encryption vault (#21). |
| Derive `userId` in the worker from the row itself | Circular: the worker would need an unscoped read to _get_ the row whose owner it wants to scope by. Threading the owner through the job payload keeps every read scoped.       |

---

## 8. Risks & trade-offs

- **Private memories lose vector recall** until a local embedder lands. Accepted and
  documented (ADR-0003 §RQ1); FTS/keyword recall covers the interim.
- **Job-payload owner is now load-bearing.** A bug that drops `userId` from a job payload
  would make the worker's `findById(userId, …)` return `null` and silently skip encode.
  Mitigation: `userId` is a required field on both job interfaces, and the worker's
  early-return on a missing row already matches the tombstone/gone case (no crash, just a
  no-op) — observable via the encode-state remaining `pending`/`encoding`.
- **New surface to maintain.** Two provider flags + two choke-point functions. Kept minimal
  and covered by the pure regression test.

---

## 9. Rollout

- **No migration.** Schema is unchanged; this is type/predicate + job-payload shape only.
- **Backward compatibility.** Job payloads gain a field; in-flight jobs from before deploy
  (rare in single-founder Phase 0) would lack `userId` — acceptable, as those workers
  no-op rather than leak. A drain before deploy avoids even that.
- **Observability.** `privacy.embedding-skipped` / `privacy.summarize-skipped` log events
  mark every fenced step; `embedded: false` in the encode result reflects fences and cache
  hits alike.

---

## 10. References

- [ADR-0003 — Privacy foundations](../decisions/0003-privacy-foundations.md)
- [ADR-0001 — Encoder pipeline](../decisions/0001-encoder-pipeline.md)
- §03.8 (isolation invariant), §11/§12 (never lose / never expose), §13.7 (`isPrivate`
  recall stripping) — `architecture/mnemo-deep-dive/`
- Issues: #110 (isolation), #112 (privacy fence), #97 (encoder summarize stage),
  #79 (keyword/FTS doorway), #76 (privacy foundations design), #21 (Phase 2 vault)
