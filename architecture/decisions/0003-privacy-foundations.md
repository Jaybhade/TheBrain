# ADR-0003: Privacy foundations — isolation invariant, soft-delete, isPrivate hardening

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #76

---

## Context

§03.8 makes user isolation a **correctness** invariant ("every store query
carries `user_id`"), and §11/§12 make "never lose / never expose a memory"
load-bearing. Three pieces are foundational — they should hold from the **first
real user**, independent of the Phase 2 vault:

1. **The isolation invariant.** Today `user_id` scoping is applied per-method by
   convention (e.g. `getById` checks `memory.userId !== userId`, recall passes
   `userId` to `searchByVector`). There is no structural guarantee that a *new*
   repository method can't forget the predicate.
2. **Soft-delete.** §11/§12 say "never hard-delete." The `tombstoned` status is
   already modeled, but there is no delete path that sets it, no tombstone-aware
   recall filter, and no audited purge job.
3. **`isPrivate` hardening.** Recall already strips private memories from the LLM
   context (the `publicHits` filter in `memory.service.ts`, §13.7). But the
   **embedding** call site (`encode-queue.ts`) embeds *every* memory — including
   private ones — via whatever provider is configured, which may be a
   third-party (OpenAI/Voyage). That is a privacy-fence gap.

The heavy **vault / envelope-encryption** work (per-user DEK/KEK, crypto-shred,
vault tier) is correctly **Phase 2** (epic #21) and is explicitly out of scope
here. This ADR records the foundations design and resolves #76's open questions.

## Decision

**We will make user isolation structurally enforced, make delete a reversible
tombstone, and extend the privacy fence to cover embedding — and prove all three
with regression tests.**

- **Isolation invariant** — audit every repository method so `user_id` is a
  mandatory predicate; add a test that asserts a cross-user read cannot be
  expressed (e.g. a repository whose every read requires a `userId` argument by
  type, so omitting it is a compile error, plus a runtime test that another
  user's row is never returned).
- **Soft-delete** — a user delete sets `status='tombstoned'` (+ `deleted_at`),
  recall and list filter tombstones out, the source row is **retained**, and a
  **separate audited purge job** is the only thing that may hard-delete (after a
  retention window). Never a hard `DELETE` on the source from the request path.
- **`isPrivate` hardening** — audit **every** third-party call site (LLM *and*
  embedding) to prove a private memory's text never leaves for a third party; add
  a regression test that fails if any such call can receive a private memory.

### These are NOT gated on the Phase 0 exit (#73)

Unlike the encoder (#74) and router (#75) feature work, these are **trust
invariants** that protect even the single founder's data and depend on nothing
in the Phase 1 DAG. The implementation tickets are therefore blocked **only** on
this design (#76), not on #73 — they may be built whenever, including during
Phase 0.

## Resolved open questions

### 1 · Does `isPrivate` exclude a memory from embedding, or embed locally only? — **Excluded from all third-party providers; recallable via in-Postgres doorways**

Phase 1 stance: a private memory's text is sent to **no third-party provider** —
not the LLM (already enforced) and **not the embedding API** (the gap this ADR
closes). Since no local embedding model is wired yet, a private memory is **not
vector-embedded**; it stays recallable through the in-Postgres keyword/FTS +
temporal doorways (#79) which never leave the database.

**Trade-off:** private memories lose *vector* recall until a **local embedder**
lands (Phase 2 vault, #21) — at which point they can be embedded locally and
regain semantic recall. This is the correct default: never trade privacy for
recall quality. (If a local embedder is considered in-scope sooner, revisit.)

### 2 · Soft-delete UX surface now, or API-only? — **API-only now**

Ship the tombstone + tombstone-aware recall + audited purge job at the **API**
layer now; the delete affordance in admin/mobile is a **later UX ticket**. This
keeps the foundational correctness work small and unblocks nothing by waiting on
a client surface.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Per-method `user_id` by convention (status quo) | Already mostly there | A new method can silently forget the predicate — no structural guarantee. Make it type-enforced + tested |
| Hard-delete on user request | Simplest; less storage | Violates §11/§12 "never lose"; irreversible; no audit. Tombstone + audited purge instead |
| Embed private memories locally now | Keeps vector recall for private | No local embedder is wired; adding one is Phase 2 (#21). Exclude from third-party embedding; FTS recall in the interim |
| Defer all of this to the Phase 2 vault (#21) | One privacy push | Isolation + don't-expose are correctness from user #1; the vault is about encryption-at-rest, a separate concern |

## Consequences

**Positive:**
- A cross-user read becomes structurally hard to express (type + test), not just
  convention — the strongest, cheapest correctness win.
- Delete is reversible and audited; no request-path can destroy a source row.
- The privacy fence is complete (LLM **and** embedding), proven by a regression
  test — closing the embedding gap before any real private data exists.

**Negative / Trade-offs:**
- Private memories lose vector recall until a local embedder lands (Phase 2);
  they remain findable via FTS/keyword.
- A repository-method audit + a delete/purge path + a retention window are new
  surface to maintain.

**Neutral / Worth noting:**
- These tickets are intentionally **not** Phase-0-gated (see Decision). They are
  the one part of the Phase 1 design set that is buildable now.
- Full envelope encryption / vault tier / crypto-shred remain Phase 2 (epic #21).

## Revisit Trigger

- Revisit the "no vector recall for private" stance the moment a **local
  embedding model** is wired — private memories should then embed locally.
- Revisit the purge retention window when a real data-retention policy or a
  legal/GDPR erasure requirement is defined.
