# ADR-0005: Per-type heat + a continuous tiering engine (text-only HOT/WARM/COOL)

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #78

---

## Context

Heat today is a **Phase 0 stub**: a single global **7-day** half-life computed
**once at capture** in [`packages/core/src/heat.ts`](../../packages/core/src/heat.ts)
(`computeHeat = recency_decay · log(1+freq) · salience`). The `heat` and `tier`
columns exist on the row ([`apps/api/src/db/schema.ts`](../../apps/api/src/db/schema.ts))
but nothing ever recomputes them — a memory's heat is frozen at the value it had
the instant it was written, so a fact you touch every day and one you never
mention again decay identically. There is no recompute loop, no per-type decay,
no re-warm on recall, and no forgetting.

[§06 (the tiering engine)](../mnemo-deep-dive/06-tiering-engine.html) specifies
the real thing: per-type half-lives, heat recomputed on a schedule **and** on
every access, hysteresis + dwell so objects don't flap at tier boundaries, and a
forgetting GC that decays *reachability* (never the source row). Its design
mantra is **slow forgetting, instant remembering** — demotion walks one tier per
cycle; a recall teleports the object straight back to HOT.

This ADR records how we will build that engine and **resolves #78's three open
questions** so the implementation tickets can be filed (gated on the Phase 0
exit, #73). It depends on the encoder (#74/ADR-0001) writing a real `type` (drives
the half-life) and a real `salience` (stretches it) — both are constants in the
stub today.

## Decision

**We will replace the compute-once stub with a continuous heat engine: per-type
half-lives, heat recomputed both on access (re-warm) and by a scheduled pg-boss
job, tier transitions damped by hysteresis + dwell, and a forgetting GC that
accelerates decay past `ttl_at` without ever deleting source data.** Scope is
**text-only**, so the engine physically targets **HOT / WARM / COOL** only;
freeze/thaw to COLD/FROZEN needs object storage (dropped, #46) and is explicitly
Phase 2.

```
read path (§05)              scheduled job (pg-boss, per-user)
  ├─ stamp last_access         ├─ SELECT candidates WHERE heat is stale       (§06.4)
  ├─ bump access_count         │     OR last_access > heat_at   ─ 500-row batches
  ├─ recompute heat            ├─ recompute heat   = recencyDecay·freq·salience (§06.1)
  └─ promote → HOT (instant)   ├─ bucket_with_hysteresis(heat, tier)           (§06.5)
                               │     move only if band crossed AND dwell elapsed
                               └─ forgetting GC: λ accelerates past ttl_at     (§06.7)
                                     decay index priority — never DELETE source
```

### The heat function (§06.1)

The canonical form, adapted to the code's existing signal names:

```
hl   = HALF_LIFE[type] · (1 + salience)      # salience stretches the half-life
λ    = ln2 / hl
rec  = exp(−λ · Δt_days)                      # f₁ ∈ (0,1], resets to 1 on access
freq = log(1 + access_count) / user_freq_norm # f₂, damped + per-user normalised
heat = clamp(rec · freq · salience, 0, 1)     # f₁ · f₂ · f₃
```

The current `computeHeat` keeps a single `DEFAULT_HALF_LIFE_MS` and an ad-hoc
`freqBoost` that does **not** match the spec; this engine replaces it with the
per-type table below and the spec's normalised `log(1+freq)` term.

### Per-type half-lives — **finalized** (resolves open question 1)

ADR-0001 *proposed* this table and explicitly deferred finalizing it to this
issue. We finalize it here, mapping §06's half-life intent onto the **code's**
5-type taxonomy (kept per ADR-0001 — no migration to the spec's
`reflective`/`identity`):

| Type | Half-life | Source |
|---|---|---|
| `prospective` | **3 d** | §06 verbatim — intentions are urgent then stale. |
| `episodic` | **14 d** | §06 verbatim — events fade unless re-accessed. |
| `emotional` | **30 d** | Affective traces fade faster than facts; salient ones persist via `(1 + salience)`. |
| `procedural` | **180 d** | How-tos / runbooks are durable. |
| `semantic` | **365 d** | §06 verbatim — facts/beliefs barely decay. |

(The §06 `reflective` 90 d and `identity` 3650 d rows are served today by
`emotional` + high-salience `semantic`; revisit only if recall quality demands
the distinction — same trigger as ADR-0001.)

### Tier bands — retune to the §06 spec, three live tiers

The code currently buckets on `TIER_THRESHOLDS = { hot 0.8, warm 0.6, cool 0.4,
cold 0.2, frozen 0 }`, which does **not** match §06.2. We **retune to the spec
bands** and, because storage is text-only, treat only the top three as physically
distinct:

| Tier | Heat band (§06.2) | Phase 1 physical store | Status |
|---|---|---|---|
| HOT | `≥ 0.60` | pg row + (later) Redis cache | live |
| WARM | `0.30 – 0.60` | Postgres rows | live |
| COOL | `0.12 – 0.30` | Postgres + pgvector | live |
| COLD | `0.04 – 0.12` | R2 object store | **Phase 2 (#46)** |
| FROZEN | `< 0.04` | R2 compressed | **Phase 2 (#46)** |

The `Tier` enum keeps all five values (they're modeled end-to-end and the freeze
protocol is real spec), but in Phase 1 an object whose heat falls into the
COLD/FROZEN bands **stays physically in COOL** — there is nowhere to freeze it to
yet. The forgetting GC still decays its heat and index priority; only the
physical eviction waits for object storage. This keeps the enum and the band math
spec-accurate while honouring the text-only scope.

### Recompute on access — instant re-warm (§06.3)

The read path (§05) does the one cheap thing synchronously: stamp `last_access =
now()`, bump `access_count`, recompute heat, and promote straight to **HOT** —
bypassing dwell and bands (recall always wins). The heavy physical reconciliation
is left to the next scheduled cycle. *Asymmetry by design: N cycles to fall, one
recall to rise.*

### Scheduled recompute job (§06.4)

A pg-boss job, **per-user**, selects only candidates whose heat is stale
(`heat_at < now() − recompute_interval(tier)`) **or** touched since last calc
(`last_access > heat_at`) — never a full-corpus scan — in **500-row batches**,
recomputes heat, and re-tiers any object that crossed a band. We run it on
**pg-boss** (already the queue substrate) rather than Temporal; the §06 spec
names Temporal, but adopting it is a separate §02.5 P08 graduation shared with
consolidation (#81) — emulate idempotent, resumable batches on pg-boss now.

### Hysteresis & dwell (§06.5)

`bucket_with_hysteresis(heat, current_tier)` applies a **0.02 dead-band**: enter a
hotter tier only above its promote threshold, leave only below the lower demote
threshold. After any migration the object is pinned for a per-tier
`min_dwell_time` (**HOT 1h / WARM 6h / COOL 24h**); a re-evaluation inside the
window is a no-op. An **explicit recall bypasses dwell and bands entirely** — the
damping only applies to automatic drift.

### Forgetting GC (§06.7) — decays reachability, never data

Past `ttl_at` the decay rate accelerates (`λ_eff = base · (1 + overdue_days)`),
demoting the object faster and weakening its index priority (and, later, graph
edge weights). The hard invariant: **nothing here issues a DELETE.** Heat → 0
means the object would be FROZEN (Phase 2); for now it sits cold-but-present in
COOL. User-initiated delete is a separate soft-delete/tombstone path (owned by
#76), not the GC.

## Resolved open questions

### 1 · `reflective`/`identity` vs `emotional`/`procedural` half-lives — **finalized on the code's 5 types**

Resolved by the ADR-0001 taxonomy decision; the finalized table is above. No
migration; §06's intent is mapped onto the existing types.

### 2 · `user_freq_norm` — **maintain a per-user cached rolling max, refreshed by the recompute job (not per-write)**

`freq = log(1+access_count) / user_freq_norm` needs a per-user denominator so a
power user's counts don't push everyone's heat out of band. Recomputing a global
`MAX(access_count)` on every write or every heat calc is wasteful. **Decision:**
cache `user_freq_norm` per user (a `users` column, or a tiny keyed cache) as
`log(1 + max_access_count)`, and refresh it as a cheap aggregate **inside the
scheduled recompute job** (the job already scans that user's hot set). Reads use
the cached value; a stale denominator only nudges absolute heat slightly and
self-corrects on the next cycle — acceptable, since tiering decisions are
relative and damped by hysteresis. **Revisit** if the norm proves too laggy for
new users (seed it at first capture).

### 3 · Materialized `heat` column vs computed-on-read — **materialized column (keep what exists)**

§06/P09 specifies heat as "a real numeric column, recomputed on a schedule and on
every access" — the migration loop reads the column to decide moves, so it must
be persisted, not derived per query. The `heat` (and `tier`) columns already
exist; we keep them materialized and add the metadata the loop needs:
**`heat_at`** (last recompute time, for the staleness predicate) and
**`tier_changed_at`** (for the dwell check). Computing heat purely on read can't
drive a background migration job and would recompute redundantly on every recall.
**Revisit** (§02.5 P09) only if the recompute write volume becomes a hot-path
cost.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Keep the single global 7-day half-life | Zero work; already shipped | It's the Phase 0 stub — a fact and a one-off decay identically; this *is* the §06 work |
| Event-driven migration on every access | Always-fresh tiers | §06.4 is explicit: accesses do the one cheap thing (stamp + promote); heavy physical moves are reconciled by the loop, or recall feels sluggish |
| Adopt Temporal now for the loop (§06.4 names it) | Matches end-state; durable/resumable | Temporal adoption is a §02.5 P08 graduation shared with consolidation (#81) — emulate idempotent batches on pg-boss first, graduate once |
| Compute heat on read, no column | No recompute writes | A background migration loop has nothing to scan; can't demote a never-read object — the whole point of forgetting |
| Implement COLD/FROZEN freeze/thaw now | Spec-complete five tiers | Needs object storage (R2), which is dropped for text-only (#46) — explicitly Phase 2 |
| Keep the code's 0.8/0.6/0.4/0.2 bands | No retune | They don't match §06.2; downstream recall ranking and the "70% demoted to WARM/COOL" exit goal assume the spec bands |

## Consequences

**Positive:**
- Heat becomes a *living* signal: daily-touched memories stay HOT, untouched ones
  cool and demote — the §06 "feels like a brain" behaviour, and the precondition
  for the Phase 1 exit goal (**>70% of corpus demoted to WARM/COOL, HOT recall
  sub-200ms**).
- The recompute is **reused verbatim by consolidation J3** (#81) — build it once.
- Recall re-warm closes the loop with the read-path SM (#80): recall-is-rewrite
  bumps `access_count` and snaps the object to HOT.
- The forgetting GC makes "important but rarely touched" facts survive (salience
  floor + half-life stretch) while genuine noise cools — without ever deleting.

**Negative / Trade-offs:**
- New background write load (the recompute job) and two new columns (`heat_at`,
  `tier_changed_at`) + a `user_freq_norm` cache — a migration and ongoing state.
- Retuning the tier bands reclassifies the **existing** corpus on first run
  (objects written under the old 0.8/0.6/… thresholds shift tiers once) — a
  one-time, expected churn; the recompute job absorbs it.
- pg-boss-not-Temporal means we hand-roll idempotent/resumable batching; correct
  now, revisited at the P08 trigger (shared with #81).
- COLD/FROZEN bands compute but don't physically evict in Phase 1, so the live
  pgvector index doesn't shrink yet — the cost win is "demote to cheap query
  path", not "evict from RAM", until #46/Phase 2.

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13; the filed
  tickets carry #73 as a blocker so the backlog enforces it. They also wait on
  the encoder (#74) landing real `type`/`salience`, and on this design issue (#78)
  closing.
- This issue **blocks consolidation (#81)** — J3 reuses the recompute, so #81's
  `Blocked by` line already names #78.
- Reinforcement / spaced-repetition (§06.8 — repeated mentions *raise salience*,
  not just heat) is a consolidation-adjacent concern; it folds into the encoder's
  near-dup reinforcement (#101) and #81, and is out of scope for these tickets.

## Revisit Trigger

- **Half-life table:** revisit if held-out recall shows `emotional`/high-salience
  `semantic` cannot stand in for §06's `reflective`/`identity` queries (same
  trigger as ADR-0001).
- **pg-boss → Temporal:** graduate the recompute + consolidation loops to Temporal
  when the §02.5 P08 trigger fires (nightly/continuous workflows outgrow
  hand-rolled resumability).
- **Materialized heat:** revisit (§02.5 P09) if recompute write volume becomes a
  measured hot-path cost.
- **COLD/FROZEN:** implement the freeze/thaw protocol (§06.6) when object storage
  (R2) lands in Phase 2 (#46/#21).
