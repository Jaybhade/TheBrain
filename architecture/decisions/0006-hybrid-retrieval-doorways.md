# ADR-0006: Hybrid retrieval doorways in Postgres — FTS + trigram, temporal B-tree, and a recursive-CTE graph walk

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #79

---

## Context

Recall today has **one doorway**: vector ANN over pgvector. The repository's only
read path is
[`searchByVector`](../../apps/api/src/modules/memory/memory.repository.ts) —
cosine nearest-neighbour over the HNSW index `memories_embedding_hnsw`, returning
`[{memory, score}]`. (`search()` is a placeholder `ILIKE`.) The only indexes that
physically exist on `memories` are the idempotency unique index and that HNSW
index ([`apps/api/src/db/schema.ts`](../../apps/api/src/db/schema.ts)); none of
the lexical / temporal / associative indexes the spec calls for are present yet.

[§04 step-4](../mnemo-deep-dive/04-write-path.html) (index fan-out) and
[§05.3](../mnemo-deep-dive/05-read-path.html) (hybrid retrieval) specify **four**
doorways, each best at a different kind of remembering:

| Doorway | Question it answers | Signal | Status |
|---|---|---|---|
| **α · vector** (semantic) | "things that mean roughly this" | cosine ANN | **have it** (#5) |
| **β · keyword** (lexical) | tip-of-tongue, exact IDs, typos | bm25 + trigram | to build |
| **γ · graph** (associative) | "what connects to X" | bounded walk | to build |
| **temporal** (when) | "when did I…", bounded ranges | B-tree time scan | to build |

Per [§10.6](../mnemo-deep-dive/12-scale-privacy-cost-quality.html) ("don't run
five datastores day one") and the [§13 Phase 1 plan](../mnemo-deep-dive/13-build-sequence.html)
("single Postgres still backs everything — pgvector + a graph extension or a
single Neo4j instance, no dedicated Qdrant/Neo4j fleet yet"), **all four doorways
live inside Postgres at this phase.** This is the day-1 form of the knowledge-graph
epic **#16** and the index layer beneath the read-path state machine (#80).

This ADR records how we build the **three missing doorways as independent
retrievers** and **resolves #79's three open questions** so the implementation
tickets can be filed (gated on the Phase 0 exit, #73). It depends on the encoder
(#74/ADR-0001) writing a real `summary` (the FTS/trigram surface, #97) and real
`entities[]` (the graph seed/edge source, #98) — both are stubs today.

The Phase 1 exit criterion this unblocks: **"graph-walk recall beats pure-vector
recall on a held-out question set."** You cannot run that eval until the graph
doorway exists.

## Decision

**We will add three Postgres-native retrievers — keyword (FTS + `pg_trgm`),
temporal (B-tree), and associative graph (a normalized edge table walked by a
recursive CTE) — each a pure repository method returning a scored, owner-scoped
`[{objectId, score, …}]` list normalized to `[0,1]`, alongside the existing
vector retriever.** Fusion of these lists (RRF + cross-encoder rerank + the
`δ·heat` nudge + the query planner + spreading activation) is **explicitly out of
scope here — it is owned by the read-path SM (#80).** This ADR builds the
doorways; #80 decides which to open and how to combine them.

```
 §05 read path                                  this ADR (the doorways)
   query ─► [ #80 query planner ]                ┌───────────────────────────┐
              picks doorways + budget            │ vectorRetriever   (have)  │  cosine ANN  → score∈[0,1]
                       │                          │ keywordRetriever  (new)   │  FTS bm25 + trgm fallback
                       ├─ fan-out (parallel) ────►│ temporalRetriever (new)   │  B-tree range / last-occ
                       │                          │ graphRetriever    (new)   │  entity nodes → CTE walk
                       ▼                          └───────────────────────────┘
              [ #80 fuse (RRF) × rerank × heat ]    each returns [{objectId, score, …}]
                       ▼
                 grounded answer
```

Each retriever is independently testable on a seeded fixture corpus (the #59 dev
seed script, already merged) — that is the per-ticket acceptance gate.

### β · Keyword doorway — Postgres FTS as the scorer, `pg_trgm` as the fuzzy fallback

Two complementary lexical mechanisms over the **`summary`** (encoder's structured
form) and **`text`** (what was actually said) columns:

- **FTS (primary scorer):** a `tsvector` over `coalesce(summary,'') || ' ' ||
  text` with a GIN index. Query parsing uses **`websearch_to_tsquery`** (safe on
  raw user input — handles quotes/`-`/`or` without throwing on punctuation),
  ranking uses **`ts_rank_cd`**, and the headline snippet uses **`ts_headline`**
  (the `[{object_id, bm25, headline}]` shape §05.3 names). This is the bm25-class
  leg.
- **Trigram (fuzzy fallback):** `pg_trgm` GIN indexes `ix_mo_content_trgm` (on
  `text`) and `ix_mo_summary_trgm` (on `summary`) per §11.4. Catches typos and
  tip-of-the-tongue partials that FTS's lexeme matching misses (FTS won't match
  `reyez` to `Reyes`; trigram will). Score is `similarity()` / `word_similarity()`.

The retriever runs FTS first; when FTS yields too few hits (rare/misspelled
tokens, names, IDs, codes), it widens with the trigram match. Both legs return a
single normalized `score`; how β is weighted against the other doorways is #80's
fusion concern.

### temporal · doorway — a B-tree on `created_at`, range + last/first-occurrence

`created_at` is the immutable event-time anchor (§11.2). Add the spec's
**`ix_mo_user_created` — `(user_id, created_at desc)`** (it does *not* exist in
the schema today) plus the partial **`ix_mo_user_active_created`** (`where status
= 'active'`) so the common "exclude tombstones" scan stays index-only. The
retriever supports two query shapes from §05.2:

- **Bounded range** ("what did I do last week"): a `created_at BETWEEN` scan in
  time order — `[{object_id, ts}]`, role usually a *filter that gates the others*,
  not a scorer (`δ≈0`).
- **Last / first occurrence** ("when did I last call mom"): `ORDER BY created_at
  DESC LIMIT 1` within an optional topic filter.

Score is a recency position in `[0,1]` for callers that want it, but temporal's
primary role per §05.2 is gating the window, not ranking.

### γ · Graph doorway — a normalized edge table walked by a recursive CTE

Two new tables (the day-1 form of #16), populated from the encoder's `entities[]`
during the index fan-out:

- **`entities`** — canonical entity nodes, one row per `(user_id,
  normalized_name)`, deduped so aliases collapse (the §05.2 "merge entity
  aliases" need). Upserted (`ON CONFLICT DO NOTHING`) when a memory's `entities[]`
  is indexed.
- **`memory_entities`** — the **memory↔entity** bipartite edge (`memory_id`,
  `entity_id`, `user_id`), `MERGE`-style idempotent upsert. Indexed on both
  endpoints so each hop is an indexed join.

The walk is a **recursive CTE**: seed entity ids → memories that mention them →
*their* other entities → more memories, capped at **depth 2** (1–2 hops, §05.3).
`graph_prox = 1 / (1 + hops)` gives the normalized score; tombstoned rows and
cross-user rows are filtered at every hop (tenancy leads every predicate).
Returns `[{object_id, graph_prox, path}]`.

## Resolved open questions

### 1 · `pg/AGE` extension vs plain recursive CTE — **recursive CTE**

`pg/AGE` is closer to the Cypher end-state, but it is **a new extension** (often
unavailable on managed Postgres, and another operational surface) for a Phase 1
that needs only **1–2 hop** bipartite walks — which a recursive CTE expresses
natively with **zero new extensions** (§10.6). The end-state graph is **Neo4j
under epic #20**, explicitly gated on the spec's graduation trigger (**>3 hops @
p95 > 200 ms** / relational queries the CTE can't serve). We emulate on a CTE now
and graduate at that named trigger — the same "emulate-then-graduate" posture
ADR-0005 took for pg-boss-not-Temporal. **Revisit** when the #20 trigger fires.

### 2 · `links[]` jsonb on the row vs a separate edge table — **a separate normalized edge table** (`entities` + `memory_entities`); `links[]` stays a denormalized convenience view

A multi-hop walk must **JOIN on indexed edge endpoints**. The existing `links[]`
jsonb column cannot be that join target: walking it means `jsonb_array_elements`
per row per hop with no index to seek on — O(corpus) per hop. A normalized
`memory_entities` table with B-tree indexes on each endpoint makes every hop an
indexed join, which is the whole point of a graph doorway. It also gives entity
**identity** (canonical nodes for alias merge) that a per-row array can't.
**Decision:** the edge table is the graph-walk authority; `links[]` (already
modeled, already written) **stays** as the per-row denormalized view for
provenance/display and the recall-detail UI — it is not removed, it is just not
the walk surface. (Entity↔entity co-activation edges and edge-weight decay are a
Phase 2 / consolidation concern, #81 — Phase 1 keeps the graph **bipartite**:
memory↔entity, walked memory→entity→memory.)

### 3 · FTS config/language and trigram thresholds — **`english` config, `websearch_to_tsquery`, `pg_trgm.similarity_threshold = 0.3`**

- **FTS config:** the built-in **`english`** text-search config. Phase 1 is the
  founder + a handful of English-speaking alpha users (§13); a per-user/language
  config is a Phase 2 concern when non-English corpora appear. Parse user queries
  with **`websearch_to_tsquery('english', …)`** (never `to_tsquery` on raw input
  — it throws on stray punctuation).
- **Trigram threshold:** keep Postgres's default **`0.3`** for the `%` similarity
  operator (set via the `pg_trgm.similarity_threshold` GUC, tunable per-session),
  and use `word_similarity`/`%>` for short partial "almost on my tongue" matches.
  0.3 is the well-tested default; we only retune if the seeded-corpus eval shows
  it over- or under-matching.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Keep vector-only recall | Already shipped; simplest | It's the Phase 0 stub; §05.3 needs four doorways and the Phase 1 exit gate needs graph-walk to *beat* pure-vector — impossible to even measure with one doorway |
| `pg/AGE` for the graph now | Closer to the Neo4j end-state; Cypher | New extension, often unavailable on managed PG, for 1–2 hop walks a CTE does natively — Neo4j is the real graduate (#20) at a named trigger, not AGE as a halfway house |
| `links[]` jsonb as the walk surface | Zero new tables; column exists | No index to seek per hop → O(corpus) walks; no entity identity for alias merge — defeats the purpose of a graph doorway |
| Stand up Neo4j / Qdrant now | Matches the end-state topology | §10.6 / §13 are explicit: one Postgres in Phase 1; dedicated stores are Phase 2 (#20/#21) once scale demands them |
| Build fusion + reranker here too | "Finish recall in one issue" | §05.1 fusion/RRF/cross-encoder/planner/spreading-activation is a whole state machine — it's #80; conflating them makes both un-reviewable. Doorways must exist first |
| `ILIKE` instead of FTS/trigram | The current `search()` already does it | No ranking (no bm25), no headline, no typo tolerance, and `%term%` can't use an index — exactly the leg §05.3 says FTS+trgm replaces |

## Consequences

**Positive:**
- Recall gains the three missing doorways, each a small pure repository method —
  the **index layer** the read-path SM (#80) fuses over, and the prerequisite for
  the Phase 1 "graph-walk beats vector" eval.
- Everything stays in **one Postgres** (§10.6) — no new datastore to run, secure,
  or back up in Phase 1.
- The edge table is the **day-1 knowledge graph (#16)** and the seam that
  graduates to Neo4j (#20) behind the same `[{objectId, score}]` contract — #80
  never learns the graph moved stores.
- Each retriever is independently unit-testable on the #59 seed corpus, so each
  ticket ships with a real test (the AC).

**Negative / Trade-offs:**
- New schema: two tables (`entities`, `memory_entities`), a generated `tsvector` +
  GIN index, two `pg_trgm` GIN indexes, and the temporal B-trees — a migration and
  ongoing write cost on the index fan-out (entity resolution per capture).
- A recursive CTE walk is fine at depth ≤2 but degrades past that; we accept the
  **>3-hop / p95>200ms** ceiling as the explicit Neo4j graduation trigger (#20)
  rather than over-building now.
- Trigram + FTS both index `text`/`summary` — some storage overlap, justified by
  their different strengths (lexeme vs character-gram).
- Entity resolution is **normalized-name dedup only** in Phase 1 (lowercase/trim);
  true coreference ("Sarah Chen" vs "Sarah P.") is a consolidation/#81 concern —
  Phase 1 will over-split some entities, an accepted recall-precision cost.

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13; the filed
  tickets carry #73 as a blocker. They also wait on the encoder writing real
  `summary` (#97, for FTS) and `entities[]` (#98, for the graph), and on this
  design issue (#79) closing.
- This issue **blocks the read-path SM (#80)** — #80's fusion needs these
  retrievers to exist; #80's `Blocked by` line already names #79.
- The temporal doorway reuses indexes the tiering engine also wants
  (`(user_id, created_at)`), but the two planes read different columns —
  no coupling, just a shared B-tree.

## Revisit Trigger

- **CTE → Neo4j:** graduate the graph doorway to Neo4j (#20) when walks need **>3
  hops** or the recursive CTE breaches **p95 > 200 ms** on a real corpus.
- **FTS language/config:** add per-user/language configs when a non-English corpus
  appears (Phase 2 multi-user).
- **Trigram threshold:** retune off the default `0.3` if the seeded-corpus eval
  shows systematic over/under-matching.
- **Entity coreference:** upgrade normalized-name dedup to real coreference
  resolution when consolidation (#81) lands and over-split entities measurably
  hurt graph-walk recall.
- **`links[]` vs edge table:** revisit only if the denormalized `links[]` view and
  the edge table drift — they serve different readers and should stay independent.
