# ADR-0006: Nightly consolidation — a per-user, idempotent, resumable pg-boss workflow (compaction → summarize → re-tier → belief migration → insight mining)

**Date:** 2026-07-01
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #81

---

## Context

Nothing runs at night today. Capture → encode → store → recall is entirely
request-driven; the corpus only ever grows, never consolidates. [§08 (the
consolidation plane)](../mnemo-deep-dive/08-consolidation.html) specifies the
opposite of the write path: a **per-user nightly workflow** of ordered,
idempotent, resumable jobs that turn the day's raw captures into durable
structure — merging fragments, rolling clusters up the abstraction ladder,
decaying and re-tiering, reconciling beliefs, and mining insights for tomorrow's
nudges. This is epic **#15**, and "**nightly consolidation runs unattended for 14
nights with zero data-loss incidents**" is a stated **Phase 1 exit criterion**
(§13).

Its inputs now exist or are designed. ADR-0001 (#74) gives the encoder's
`summary`, `type`, `salience`, and `entities[]` — consolidation has nothing to
consolidate until captures are typed/summarized objects rather than raw text.
ADR-0003 (#78, heat-tiering) gives the `heat` recompute that **J3 reuses
verbatim** over the corpus. ADR-0003 *already named* the orchestration choice as a
shared, deferred decision: "*Adopting Temporal is a separate §02.5 P08 graduation
shared with consolidation (#81) — emulate idempotent+resumable batches on pg-boss
first.*" This ADR records the consolidation design and **resolves #81's three open
questions** (Temporal-vs-pg-boss; the batch model tier; the per-user timezone
field) so the implementation tickets can be filed, gated on the Phase 0 exit
(#73).

The current code is the honest **Phase 0** null state: a `users` table with no
timezone, a `memories` table with `status`/`tier`/`salience`/`deleted_at` (the
last added by #111) but **no** `superseded_by`, `merged_from`, or `derived_from`
provenance edges, and **no beliefs table** at all. pg-boss already runs two
queues ([`encode-queue.ts`](../../apps/api/src/modules/memory/encode-queue.ts),
[`reminders-queue.ts`](../../apps/api/src/modules/notifications/reminders-queue.ts))
with the exact primitives consolidation needs — `singletonKey` dedup, retries,
`startAfter` scheduling.

## Decision

**We will build consolidation as a single per-user nightly pg-boss workflow,
scheduled at ~03:00 in the user's local timezone, idempotent on `(user_id,
night)`, short-circuiting on a quiet day, and resumable job-by-job via a persisted
progress row — running five jobs in order (J1 compaction → J2 summarize → J3 decay
& re-tier → J5 belief migration → J6 insight mining), with J4 Hebbian
strengthening explicitly deferred.** The "workflow" is plain in-process
orchestration over pg-boss (no Temporal runtime in Phase 1 — the durability and
resumability are *emulated*, see open question 1); each job is an independently
testable unit on the seed corpus with fake model providers. Every merge and every
belief supersession is **reversible** (tombstone + back-edge, never a hard delete)
— the system never silently destroys or overwrites what the user told it.

```
 pg-boss cron, per user, ~03:00 user-tz
   │  (singletonKey = "consolidate:<user_id>:<night>"; one run per user per night)
   ▼  ⓪ short-circuit: no captures & no due re-tier today → record night, exit
   ▼  resume point ← consolidation_progress(user_id, night, last_completed_job)
   ├─ J1 Compaction:   cluster day's captures on cosine ≥ 0.86 AND ~90-min window;
   │                   strong-model merge → 1 richer object (∪ entities, max salience);
   │                   fragments → status='tombstoned', superseded_by, merged_from (reversible)
   ▼  J2 Summarize:    roll clusters up RAW→EPISODIC→SEMANTIC→THEMATIC; new object
   │                   carries derived_from[] back-edges to every source (no orphan summaries)
   ▼  J3 Decay/re-tier: reuse ADR-0003 heat recompute over the corpus; re-embed objects
   │                   J1/J2 changed; migrate tiers under hysteresis+dwell
   ▼  J5 Belief migr.: new semantic objects vs stored beliefs on same subject/predicate →
   │                   agree | refine | contradict; supersede ONLY if newer AND +0.2 more
   │                   confident, else flag CHANGED_VIEW for a gentle question (never silent)
   ▼  J6 Insight mine: themes / neglected prospective intents / emotional patterns;
   │                   score usefulness − cost_of_surfacing; survivors → §07 notification policy
   ▼  mark night complete (idempotent: re-running the night is a safe no-op)
      (J4 Hebbian link strengthening — needs a co-activation recall log + richer graph — deferred)
```

### The jobs (each becomes one implementation ticket)

1. **Scheduler & resumable harness (§08.3):** the per-user nightly trigger, the
   `(user_id, night)` idempotency key, the `consolidation_progress` row that lets
   a crashed run resume at the next unfinished job (not re-run J1–J3), the
   quiet-day short-circuit, and the **`users.timezone`** field the schedule reads.
   This ticket introduces the harness the five jobs plug into.
2. **J1 Compaction (§08.5):** cluster the day's captures requiring **both** cosine
   `≥ 0.86` **and** a **~90-minute** window (high similarity *alone* is a theme for
   J2, not a merge); a strong-model pass writes one richer object (union entities,
   max salience); fragments are **tombstoned** with `superseded_by` + `merged_from`
   and their graph edges re-pointed — fully reversible.
3. **J2 Summarize (§08.6):** roll related clusters up the abstraction ladder
   (episodic → semantic → thematic); the new object **must** carry `derived_from[]`
   back-edges to every source — a summary that can't cite its sources is a
   hallucination, and the edges let J3 re-embed when a source changes.
4. **J3 Decay & re-tier (§08, §06):** reuse ADR-0003's `heat` recompute over the
   corpus (`hl = HALF_LIFE[type]·(1+salience)`, `heat = clamp(rec·freq·salience)`),
   apply hysteresis+dwell tier moves, and re-embed the objects J1/J2 changed. This
   is a thin orchestration over the heat engine, not a reimplementation.
5. **J5 Belief migration (§08.7):** for each new semantic object, compare against
   stored beliefs on the same subject/predicate and classify
   `agree | refine | contradict`; on contradiction **supersede only when the new
   belief is both more recent AND ≥0.2 more confident**, else keep both and flag
   `CHANGED_VIEW` for a gentle metacognitive question (§12). **The system never
   silently overwrites a belief.**
6. **J6 Insight mining (§08.8 → §07):** mine recurring themes, neglected
   prospective intents (past soft deadline), and emotional patterns; score each on
   **`usefulness − cost_of_surfacing`** and pass only survivors to the §07
   notification policy. The bar is not "is it true?" but "would the user feel
   *served* or *surveilled*?" — sensitive insights get a higher threshold and are
   never cold-pushed.
7. **Merge/supersession reversal (§08.5, §08.7):** the inverse operation — restore
   a J1-merged fragment set or a J5-superseded belief by clearing the tombstone and
   back-edges. Reversibility is a design invariant, so it ships as a first-class,
   tested path, not an afterthought.

## Resolved open questions

### 1 · Temporal vs pg-boss for the durable/resumable nightly workflow — **emulate idempotent + resumable on pg-boss now; graduate to Temporal at the shared §02.5 P08 trigger**

§08.3 sketches the workflow in Temporal terms (a durable `@workflow` whose
activities survive a pod dying mid-night and resume without re-running completed
work). Temporal genuinely fits the shape — but standing up a Temporal cluster is
new infrastructure that §10.6's "don't run five datastores day one" posture and
ADR-0003's explicit deferral both argue against now. **Decision:** emulate the two
properties we actually need on the pg-boss we already run:

- **Idempotency** — the job's `singletonKey` is `consolidate:<user_id>:<night>`,
  so a re-delivered or double-scheduled night cannot run twice concurrently, and
  re-running a completed night is a safe no-op.
- **Resumability** — a `consolidation_progress(user_id, night, last_completed_job,
  …)` row records the last finished job; on retry the workflow skips to the next
  unfinished job rather than re-running J1–J3. Each job is itself keyed by
  `(user_id, night, job)` so a re-executed job overwrites rather than duplicates.

This is the same "emulate-then-graduate" stance ADR-0003/0004/0005 took. **Revisit
— and adopt Temporal — at the §02.5 P08 trigger** (shared with the rest of the
scheduling plane): when per-user nightly fan-out outgrows a single API instance's
pg-boss, or when the hand-rolled progress/resume bookkeeping starts costing more
than a Temporal dependency would. The job boundaries are drawn so that swap is a
runtime change, not a redesign.

### 2 · Batch model tier for the strong-model roll-ups (J1 merge, J2 summarize, J5 stance) — **route through the model router (#75) as a `batch`/`strong` capability, fake-by-default; no synchronous-latency budget**

J1/J2/J5 each need a *strong* model, but unlike recall they run **off the
synchronous budget** — nightly, per user, latency-insensitive. They are the
natural first consumer of a **batch tier** (§12 L3). **Decision:** consolidation
calls the model through the existing router seam (ADR-0002, #75) requesting a
`strong`/`batch` capability, **fake/deterministic by default so CI stays offline**,
and the router governs cost and applies the batch tier when a key is present.
Consolidation does **not** hard-wire a vendor or a batch API; if #75's batch tier
isn't ready when these tickets land, they run on the existing strong seam and
graduate to batch pricing transparently. This keeps the cost-governance story in
one place (the router) and CI hermetic.

### 3 · Per-user timezone — **add `users.timezone` (IANA string, device-reported, nullable→UTC default)**

The schedule fires "~03:00 in the user's local time," and §07 quiet-hours need the
same field, but the `users` table has no timezone today. **Decision:** add
`users.timezone TEXT` holding an IANA zone (e.g. `America/New_York`), populated
from the device's reported zone and updated when it changes (a traveling user's
device reports the new zone, §07.9); **null is treated as `UTC`** so the scheduler
degrades gracefully for users who never reported one. This is a one-column
migration owned by the scheduler ticket — the first consumer — and is shared
infrastructure for the whole scheduling/notification plane.

### Sub-decision · Beliefs are semantic memory objects, not a new table (Phase 1)

J5 reconciles "beliefs," but there is no `beliefs` table and §08 does not demand
one. **Decision:** a belief **is** a `semantic`-type memory object; J5 compares new
semantic objects against existing semantic objects on the same subject/predicate
and records the relationship with the **same** reversible primitives the rest of
consolidation uses — `superseded_by` for a supersession, a `CHANGED_VIEW` flag (a
column or tag) for an unresolved contradiction. No new table in Phase 1. **Revisit**
if belief reconciliation needs structured subject/predicate indexing that
semantic-object scans can't serve efficiently.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Adopt Temporal now (the spec's framing) | Durable/resumable workflow is exactly its job | New cluster/datastore vs §10.6's one-Postgres posture; ADR-0003 already deferred it to the shared P08 trigger — emulate the two properties we need on existing pg-boss, graduate later |
| One big "consolidate" LLM/job call per night | Less plumbing | Can't test J1 clustering / J5 stance / J6 scoring in isolation; no resume granularity (a crash re-runs everything); no per-job idempotency — reproduces the anti-pattern the job split exists to avoid |
| Hard-delete merged fragments / overwrite superseded beliefs | Smaller corpus, simpler | Violates §08's reversibility invariant and §11/§12 "never silently overwrite"; tombstone + `superseded_by`/`merged_from` keeps merges and belief changes undoable and auditable |
| A dedicated `beliefs` table now | Clean belief model | Premature — a belief is a semantic object; a table adds a migration and a sync surface before we know the query shape. Use semantic objects + reversible edges; revisit on need |
| Include J4 Hebbian strengthening in this tranche | "Finish §08 in one pass" | J4 needs a co-activation recall log and a richer edge-weighted graph that don't exist yet — filing it now would block the whole tranche on infrastructure; defer to its own ticket |
| Global fixed-time nightly batch (one cron for all users) | Trivial scheduling | Wrong for a per-user product spanning timezones (3am for whom?); §07 needs per-user tz anyway — pay the `users.timezone` cost once |

## Consequences

**Positive:**
- The corpus stops being append-only: fragments merge, clusters summarize, cold
  objects decay, contradictory beliefs reconcile — the substrate recall reads from
  gets **denser and more structured every night**, which is the §08 thesis and a
  Phase 1 exit gate.
- Reversibility is structural: every merge (`merged_from`) and supersession
  (`superseded_by`) is a tombstone + back-edge, so consolidation can be **wrong and
  recoverable** rather than destructive — the explicit posture for an automated
  process touching user memory.
- Idempotent + resumable on `(user_id, night)` means a crashed pod, a retry, or a
  double-schedule never double-merges or loses a half-night — directly serving the
  "14 nights unattended, zero data-loss" criterion.
- Each job is unit-testable on the seed corpus with fake providers (clustering,
  stance classification, insight scoring are all deterministic to assert), so CI
  stays offline and each ticket ships with a real test.
- J3 **reuses** ADR-0003's heat recompute and J6 **feeds** ADR-0004's (§07)
  notification policy — consolidation is the plane that closes the loop between
  tiering and nudging, not a silo.

**Negative / Trade-offs:**
- Emulating durability on pg-boss puts the resume/idempotency bookkeeping
  (`consolidation_progress`, per-job keys) in our code — correctness we own rather
  than inherit from Temporal. Mitigated by keeping job boundaries clean so the
  Temporal swap stays a runtime change, and by testing resume explicitly (kill
  after J2, assert J1–J2 not re-run).
- Strong-model roll-ups (J1/J2/J5) are real nightly cost that scales with users ×
  captures; mitigated by the quiet-day short-circuit, the batch tier, and the
  router's budget caps — but it's a cost line to watch as the corpus grows.
- J6 insight mining is the highest-risk surface for *creepiness*: a wrong or
  ill-timed emotional insight erodes trust faster than silence. The
  `usefulness − cost` gate and "served, not surveilled" bar are the guard, and
  sensitive classes are in-context-only, never cold-pushed.
- More moving parts running unattended at night — but each is bounded, idempotent,
  and reversible, and a failure short-circuits the night rather than corrupting it.

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13; the filed
  tickets carry #73 as a blocker. They also build on the **encoder (#74)** — there
  is nothing to consolidate until captures are typed/summarized objects — and on
  **heat-tiering (#78)** for J3, both reflected in `blocked_by`.
- The schema additions (`users.timezone`, `memories.superseded_by`,
  `memories.merged_from`, `memories.derived_from`) are introduced by the jobs that
  first need them (scheduler / J1 / J2) rather than one big migration, so each
  column lands with its consumer and test.
- **J4 Hebbian link strengthening is explicitly out of this tranche** — it depends
  on a co-activation recall log (a read-path concern) and a weighted graph that
  Phase 1's recall work (#80) only begins to build; it gets its own ticket once
  those exist.
- Belief reconciliation rides semantic objects + reversible edges, deferring a
  dedicated belief store (sub-decision above) — consistent with not running more
  datastores than the product has earned.

## Revisit Trigger

- **Orchestration:** adopt Temporal at the §02.5 P08 trigger — when per-user
  nightly fan-out outgrows single-instance pg-boss, or the hand-rolled
  progress/resume bookkeeping costs more than the dependency would.
- **Model tier:** when #75's batch tier lands, confirm J1/J2/J5 route to it; if
  nightly model cost still dominates, push more of the merge/summarize work to
  cheaper local models.
- **Beliefs:** introduce a dedicated belief store if subject/predicate
  reconciliation needs indexing that semantic-object scans can't serve.
- **J4 Hebbian:** file and build once the co-activation recall log and weighted
  graph exist (post-#80).
- **Insight aggressiveness:** tune the `usefulness − cost` threshold from real
  feedback (§07 feedback loop) — start conservative; loosen only on evidence the
  surfaced insights are wanted.
- **Quiet-day heuristic:** revisit the short-circuit condition if it skips nights
  that should have re-tiered or mined a slow-burn theme.
