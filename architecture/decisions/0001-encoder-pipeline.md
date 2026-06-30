# ADR-0001: The encoder pipeline — staged enrichment into a structured memory_object

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #74

---

## Context

The encoder is the single biggest gap between spec and code, and the **keystone**
of Phase 1 (§13). Today the write path is a faithful **Phase 0 stub**:

- `apps/api/src/modules/memory/memory.service.ts` **hardcodes** `type = 'episodic'`
  and writes `salience = 0.6`, `confidence = 0.7` as constants.
- The async worker `encode-queue.ts` only **embeds** the captured text into
  pgvector and runs one "dumb rule" (`reminder-arm.ts`) that flips a future-time
  intention to `prospective`.

As a result, a whole row of fields that are **already modeled** in
[`packages/types/src/memory.ts`](../../packages/types/src/memory.ts) and **already
have columns** in [`apps/api/src/db/schema.ts`](../../apps/api/src/db/schema.ts) are
**never written**: `summary`, `entities[]`, `tags[]`, `links[]`, real
`salience`/`confidence`, `version`, `provenance.history`, and all `typeAttrs`
except prospective. They are inert because the encoder is a stub.

[§04 (write path)](../mnemo-deep-dive/04-write-path.html) and
[§11 (memory object)](../mnemo-deep-dive/11-memory-object.html) specify the real
encoder. This ADR records **how we will build it** and resolves the open
questions that issue #74 flagged as blockers, so the implementation tickets can
be filed and worked (gated on the Phase 0 exit, #73).

## Decision

**We will replace the stub `runEncode` with a single async encode worker composed
of discrete, independently-testable stages**, each calling the **`fast`/cheap
model class** (via the model router, #75) and emitting one or more structured
`memory_object` drafts, which are then persisted and re-embedded off the
`summary`.

We deliberately keep this as **stages inside one pg-boss worker**, not a roster
of separate Encoder/Linker/Scheduler agents — the multi-agent split (§09) is a
Phase 1-late / Phase 2 graduation, triggered per §02.5, not day-one work.

### Encoder output schema (§04.6)

```
memory_object_draft {
  object_id        : uuid          # uuid5(parent_capture_key, n) — stable per child
  parent_capture   : uuid          # uuidv7 capture key shared by sibling objects
  origin_text      : string        # the raw capture, retained on every child
  type             : MemoryType     # classified (see taxonomy decision below)
  summary          : string        # structured; FTS + recall reconstruction source
  entities         : { key, text, role, resolved }[]
  tags             : string[]
  salience         : number[0..1]  # derived, replaces the 0.6 constant
  confidence       : number[0..1]  # derived, replaces the 0.7 constant
  suggested_ttl    : ISO-8601 duration | null
  trigger?         : string        # prospective only
  encoder_version  : int           # stamped for backfill / versioned re-encode
}
```

### The stages (each becomes one implementation ticket)

1. **Type classifier** — replace hardcoded `episodic` with a real classifier over
   the 5 types (taxonomy below).
2. **Summary generation** — write the structured `summary`; re-embed off it.
3. **Entities / tags extraction** — NER/keyword pass fills `entities[]` (with a
   `resolved` flag) and `tags[]`.
4. **Salience / confidence derivation** — derived per object; these feed §06 heat
   and §05 ranking, so they must be *real* before any calibration eval is
   meaningful.
5. **Per-type `typeAttrs`** — episodic `participants`/`location`, semantic
   `subject`/`predicate`, emotional `valence`/`arousal`, procedural `steps`.
6. **Attention gate (§04.4)** — drop filler / self-cancels ("scratch that") and
   near-duplicates (cosine ≥ 0.94 within a 5-minute window; fold into the earlier
   object, bump salience). Bias **when in doubt, keep** (tag `low_confidence`,
   short TTL). VAD/audio sub-rules are out of scope (text-only, #46).
7. **Multi-object split (§04.5)** — one capture may yield N objects sharing
   `parent_capture` + `origin_text`, each typed/embedded/scheduled independently.
8. **`encoder_version` stamping + backfill** — enables `WHERE encoder_version <
   current` re-encode without destroying v1.

## Resolved open questions

### 1 · Type taxonomy reconciliation — **KEEP the code's 5-type set**

Spec §06 keys half-lives on `episodic / prospective / reflective / semantic /
identity`; the code models `episodic / semantic / prospective / emotional /
procedural`.

**Decision: keep the code's set** — `episodic`, `semantic`, `prospective`,
`emotional`, `procedural`. The code already ships validated `typeAttrs`
sub-schemas for `emotional` (valence/arousal) and `procedural` (steps); adopting
the spec's `reflective`/`identity` would mean rewriting those schemas, a DB
migration, and discarding working code — for a taxonomy that is itself
provisional. We map the §06 half-life intent onto the code's types instead:

| Type | Half-life (proposed) | Rationale |
|---|---|---|
| `prospective` | **3 d** | §06 verbatim — intentions are urgent then stale. |
| `episodic` | **14 d** | §06 verbatim — events fade unless re-accessed. |
| `emotional` | **30 d** | Affective traces fade faster than facts; salient ones persist via the `(1 + salience)` multiplier. |
| `procedural` | **180 d** | How-tos / runbooks are durable. |
| `semantic` | **365 d** | §06 verbatim — facts/beliefs are long-lived. |

Half-life formula stays `hl = HALF_LIFE[type] · (1 + salience)` (§06.1). These
numbers are **proposed here and finalized in arch-heat-tiering (#78)** — that
issue owns the heat table and will calibrate against real data. (Mapping note: a
future `reflective`/`identity` need is served today by `emotional` + high-salience
`semantic`; revisit only if recall quality demands the distinction.)

### 2 · Which fast model — **`fast` class via the model router (#75)**

Classification and summary run on the **cheap tier** (gpt-4o-mini-class, wired via
#48/#66). The §12 "cardinal sin" is a strong model on the ingest path, so this is
load-bearing: the encoder requests the `fast` **class**, never a vendor, and the
router (#75) enforces it. A test must assert the ingest path can only use `fast`.
The encoder tickets are therefore soft-sequenced behind #75 landing the class
router; until then they target the existing LLM seam's fake/cheap provider so CI
stays offline.

### 3 · Idempotency — **UUIDv7 capture key + `uuid5(capture_key, n)` child ids**

Adopt a **UUIDv7 `parent_capture` key** stamped at capture, with deterministic
child ids `uuid5(parent_capture, n)` and `ON CONFLICT DO NOTHING` on insert. This
makes the *whole* encode idempotent under retry/replay even when a capture splits
into N objects — the current single idempotency-key column cannot name the
children. The existing idempotency key remains the capture-level dedupe; the
uuid5 children are the object-level dedupe.

### 4 · Multi-object split — **defer; ship single-object enrichment first**

Stages 1–6 + 8 enrich a **single** object per capture and deliver most of the
value (real type, summary, entities, salience, typeAttrs, attention gate,
versioning). **Multi-object split (stage 7) is sequenced last**, after the
single-object pipeline is proven — it depends on the classifier and summary
stages and adds the most idempotency surface. This de-risks the keystone: we get
a working real encoder early and add fan-out once the core is trustworthy.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| One big "encode" LLM call returning the whole object | Simple; one round-trip | Stages can't be tested in isolation; one bad field fails the whole encode; harder to cost-control per stage |
| Keep the deterministic stub, hand-label later | Zero model cost | Never produces a brain — this *is* the Phase 1 work; the stub was the Phase 0 plan |
| Split into separate Encoder/Linker/Scheduler agents now (§09) | Matches the end-state roster | Multi-agent orchestration is Phase 1-late / Phase 2; start as stages in one worker and graduate on the §02.5 trigger |
| Adopt the spec's `reflective`/`identity` taxonomy | Matches §06 half-life table verbatim | Rewrites working `typeAttrs` schemas + a migration for a provisional taxonomy; map the intent onto the existing types instead |

## Consequences

**Positive:**
- The modeled-but-dead fields (`summary`, `entities`, `salience`, `typeAttrs`, …)
  become real, unblocking heat/tiering (#78), hybrid recall (#79), the read-path
  SM (#80), and consolidation (#81).
- Discrete stages are each hermetically testable with the **fake** provider, so
  CI stays offline and each ticket lands independently.
- No type-taxonomy migration; no discarded code.

**Negative / Trade-offs:**
- The encoder now depends on the model router (#75) for cost-safe classification;
  until #75 lands, encoder tickets run against the fake/cheap seam.
- Per-type half-lives for `emotional`/`procedural` are judgement calls (no spec
  verbatim), to be calibrated in #78.
- Multi-object split is deferred, so a compound capture is initially stored as one
  object until stage 7 lands.

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13 — design is
  allowed now; coding the stages waits for the dogfood gate to close. The filed
  tickets carry that gate as a blocker so the backlog enforces it.

## Revisit Trigger

- Revisit the **taxonomy** if held-out recall shows `emotional`/high-salience
  `semantic` cannot stand in for `reflective`/`identity` queries.
- Revisit **stages-in-one-worker** when the §02.5 multi-agent trigger fires
  (encode latency or orchestration complexity crosses the documented threshold).
- Revisit **deferred multi-object split** once single-object enrichment is proven
  and compound captures are observably lossy.
