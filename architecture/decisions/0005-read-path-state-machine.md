# ADR-0005: Recall as a read-path state machine — plan → fuse → rerank → reconstruct → confidence → (miss) spread

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #80

---

## Context

Recall today is a **straight line**: embed the query → one ANN call
([`searchByVector`](../../apps/api/src/modules/memory/memory.repository.ts)) →
flat filter at `RECALL_MIN_SCORE = 0.4` → LLM answer → cite only the ids the model
reports using (`selectCitations`/`isGroundedAnswer` in
[`recall.ts`](../../apps/api/src/modules/memory/recall.ts)). It already does two
things right — the privacy fence (private memories never reach the model) and the
#67 fix (no citation on a grounded "don't know") — but it has **one doorway, no
fusion, no rerank, a single scalar confidence (`topScore`), and no miss-loop.**

[§05](../mnemo-deep-dive/05-read-path.html) specifies recall as a **state
machine**: a query planner that classifies the ask and budgets the fan-out;
parallel retrieval across the four doorways (ADR-0004, #79); reciprocal-rank
fusion; a cross-encoder rerank plus a `δ·heat` warmth bonus; grounded
reconstruction where every claim carries a citation; a citation verifier that
strips unsupported sentences; conservative confidence bands that answer / hedge /
refuse; and — on a sub-threshold miss — bounded spreading activation. And every
successful recall is itself a small write (§05.8). This is epic **#13**.

This ADR records how we build that machine and **resolves #80's three open
questions** so the implementation tickets can be filed. It is the **integration
point of Phase 1** (§02.4: the read path is the sink, built last): it is unblocked
now that the hybrid doorways exist (ADR-0004 — #79 → retrievers #136/#137/#138),
and it depends transitively on the encoder writing real `summary` (#97, citations
display it) and on the heat engine (#78) for the `δ·heat` term. It is the thing
the Phase 1 exit criterion is measured against: **"graph-walk recall beats
pure-vector recall on a held-out question set."**

## Decision

**We will replace the single-call recall with a LangGraph-style read-path state
machine, built as nine independently-testable stages over the existing doorways,
each behind a small interface so the heavy/external pieces (cross-encoder, session
cache) are swappable.** The machine is the orchestration; the doorways (ADR-0004)
are its inputs and the heat engine (ADR-0003) feeds its warmth term. The current
`ask()` is the degenerate one-doorway form of it; we grow it stage by stage rather
than rewrite it, so each PR ships green and the privacy fence + #67 behaviour are
preserved at every step.

```
 query + session ctx
        │
   ┌────▼─────┐  classify {lookup|temporal|summarize|open}      §05.2
   │ 1·PLANNER │  → per-doorway k, weights {α,β,γ,δ}, budget_ms, reconstruct mode
   └────┬─────┘
        │ fan-out (parallel, budgeted — slow doorway is cancelled, not awaited)
   ┌────▼──────────────────────────────────┐
   │  vector · keyword · temporal · graph   │  the four doorways (ADR-0004)
   └────┬──────────────────────────────────┘
   ┌────▼─────┐  2·RRF (K=60, rank-based, scale-free)            §05.4
   │ 2·FUSE   │
   └────┬─────┘
   ┌────▼─────┐  3·cross-encoder on top ~30  +  δ·heat bonus     §05.4
   │ 3·RERANK │
   └────┬─────┐
   ┌────▼─────┐  4·LLM answers from top-k ONLY, every claim [m-id]  §05.5
   │ 4·RECON  │  5·citation verifier strips uncited claims          §05.5
   └────┬─────┘
   ┌────▼─────┐  6·confidence bands: ≥0.75 answer · 0.45–0.75 hedge/clarify · <0.45 miss  §05.6
   │ 6·CONF   │
   └────┬─────┘
   miss? │ <0.45 and iters<3
   ┌────▼─────┐  7·spreading activation: seed partials · 1-hop graph · widen window · re-fuse  §05.7
   │ 7·SPREAD │──── loops back to FUSE
   └────┬─────┘
        ▼   answer + citations + confidence
   8·recall-is-rewrite (async, off the latency budget): bump access_count/accessed_at,
     recompute heat, optional summary rewrite (+version) — re-enters the §04 write path  §05.8
   9·tiny held-out eval: graph-walk vs pure-vector (the Phase 1 eval gate)
```

### 1 · Query planner (§05.2)

A fast classifier (no LLM — a cheap heuristic/keyword + intent classifier; the
encoder's `type` and query shape are enough) emits a **retrieval plan**: query
class (`lookup` / `temporal` / `summarize` / `open`), seed entities, per-doorway
`role` + `k`, fusion weights `{α, β, γ, δ}`, a `budget_ms`, and a reconstruct mode
(`single_answer` vs `cluster_summary`). The plan is a **budget, not a guess**:
retrievers that exceed their slice are cancelled and fusion proceeds with whatever
returned, which is what keeps p95 bounded when one store is slow.

### 2 · Fusion — RRF, K=60 (§05.4)

`rrf(d) = Σ 1/(K + rank_i(d))` over each doorway list, **K = 60**. Rank-based, so
it never has to compare a cosine to a bm25 to a graph-proximity — scale-free and
robust. A memory strong in two lists beats one strong in a single list.

### 3 · Rerank + heat bonus (§05.4)

A cross-encoder re-scores the **top ~30** of the RRF shortlist by reading query +
memory `summary` jointly (catches "right meaning, wrong words" the bi-encoder
missed). Then the warmth bonus: `final = w_rrf·rrf + w_ce·ce + δ·heat`, where
`heat` uses the **per-tier half-life from ADR-0003** and `δ` is near-zero for
temporal "oldest" queries. The cross-encoder only ever runs on the shortlist,
never the corpus.

### 4 · Reconstruction — grounded synthesis (§05.5)

The **only** LLM call on the read path. Top-k are formatted as a numbered evidence
list (id + summary + timestamp + optional capture text); the model is instructed
to answer **only** from that list and attach a `[m-id]` citation to every factual
span, paraphrasing with provenance rather than from parametric knowledge. The
existing privacy fence (private memories excluded from the context) and multi-turn
history (context-only, never grounds) carry through unchanged.

### 5 · Citation verifier (§05.5)

A post-check: every cited id must have been in the supplied set, and no factual
claim may be uncited. An uncited claim is a hallucination — it is **stripped** and
the answer is regenerated or downgraded, never shipped. This is the structural
generalization of the #67 fix (which already drops citations on a grounded "don't
know").

### 6 · Confidence bands (§05.6)

Confidence is computed from **three independent signals** — retrieval agreement
(do the doorways concur?), reranker margin (clear gap to #2?), and coverage (did
the evidence actually contain the asked-for fact?) — and **gates the response**:

| Band | Behaviour |
|---|---|
| **≥ 0.75** | Answer directly with citations (happy path). |
| **0.45 – 0.75** | Hedge ("I think you said…") and cite, or on a fork (which Sarah?) ask one clarifying question. |
| **< 0.45** (after the miss-loop) | "I couldn't find that." No fabrication. Optionally offer the closest partial, explicitly framed as a guess. |

This **replaces the single `RECALL_MIN_SCORE` floor** with a calibrated 3-signal
gate.

### 7 · Spreading activation (§05.7) — bounded, ≤3 iters

On a sub-threshold miss: take the best partial hits as seeds, walk **one hop** in
the graph doorway, widen the temporal window, lower the similarity floor + add
trigram-suggested keyword variants, and **re-fuse** over the enlarged pool. Stop
the instant confidence clears the bar; hard-cap at **~3 iterations** + a wall-clock
ceiling, past which the honest miss is the right answer.

### 8 · Recall-is-rewrite (§05.8) — async, off the latency budget

After the answer ships, fire a `memory.touched` event that **re-enters the §04
write path**: bump `access_count`, refresh `accessed_at`, recompute heat
(re-warming → may promote a tier, ADR-0003), and optionally fold the recall
context into a lightly-rewritten `summary` (`version++`, append
`provenance.history`). It takes the **same idempotent index path** as a write — no
special path — and never counts against the recall latency budget.

### 9 · Tiny eval (§05 / Phase 1 exit)

A hand-curated held-out question set + a runner that compares **graph-walk-enabled
recall vs pure-vector recall** on it. This is the *Phase 1* eval that proves the
exit criterion; the full **CI-gated** harness is Phase 2 (epic #22). Keeping it
tiny and hand-run now is deliberate (§13: "no eval harness beyond a hand-curated
question set" in Phase 1).

## Resolved open questions

### 1 · Cross-encoder reranker provider (hosted vs local) — **hosted, behind a `RerankProvider` interface, defaulting to Voyage `rerank`, with a fake provider for tests; routed through the model router (#75)**

The codebase already has the **provider-interface pattern** for every external
model (embedding / transcription / llm each ship `provider.ts` + `fake.provider.ts`
+ real providers). Reranking gets the same seam: a `RerankProvider` interface, a
**fake** that returns a deterministic ordering (so the rerank stage is hermetically
testable), and a default **hosted** implementation. We default to **Voyage's
reranker** because Voyage is already our embedding vendor (#4) — no new vendor
relationship, one API key — and register "rerank" as a new class in the model
router (#75) so cost/telemetry flow through the same chokepoint. A **local
bge-reranker** (ONNX/transformers) is a new heavy model dependency and serving
surface; we defer it behind the same interface and **revisit** if hosted
cost/latency on a real corpus demands it. This mirrors ADR-0003/0004's
emulate-then-graduate posture.

### 2 · Working-set session cache (§05.9 Redis) — **in-process LRU behind a `WorkingSetCache` interface for Phase 1; graduate to Redis when the API runs multi-instance**

§05.9 caches the candidate memories + resolved entities per session so a follow-up
("…and the dosage?") skips most of the fan-out. This is a **latency optimization,
not correctness** — and it is **not one of the nine required tickets**, so it does
not gate the state machine. Decision: model it as a small `WorkingSetCache`
interface with an **in-process LRU** implementation for Phase 1 (single-ish API
instance — §10.6 "don't run five datastores"; an in-process map avoids a network
hop and serialization). Redis (P01) is already a backing service in the dev stack,
so swapping the implementation when the API graduates to **multiple instances**
(where an in-process cache would fragment per-instance) is a drop-in at a named
trigger. We **defer building it** until the nine stages land and a measured
follow-up-latency win justifies it — recorded here, not filed as a ticket, to
avoid manufacturing scope beyond the AC.

### 3 · Multi-turn ask context (#55) — **already done; it folds into reconstruction as context-only, no new ticket**

**#55 is CLOSED.** `ask()` already threads `conversationHistory` through
`trimConversationHistory` and passes it to the LLM as **context only** — it never
grounds the answer and never produces citations (citations come solely from
`publicHits`). The read-path SM's reconstruction stage **inherits this unchanged**;
multi-turn does not fold into a new ticket and is not re-litigated here. (The
deeper §05.9 session-cache locality optimization is open question 2 above, distinct
from multi-turn correctness.)

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Keep the single-ANN recall | Already shipped; simplest | It's the Phase 0 stub — one doorway, no fusion/rerank/miss-loop; the Phase 1 exit gate requires fusion + graph-walk, impossible with one call |
| Score-based fusion (normalize + weighted sum) instead of RRF | Uses the raw scores we already have | Cosine, bm25, and graph-proximity are not comparable scales; normalizing is fragile and store-specific — §05.4 chose RRF precisely because it's rank-based and scale-free |
| Local bge-reranker now | Closer to a self-hosted end-state; no per-call cost | New heavy model dep + serving surface for Phase 1; Voyage rerank reuses our existing embedding vendor and routes through #75 — local is the revisit, not the start |
| Redis working-set cache now | Matches §05.9; Redis is already running | It's a latency optimization, not correctness, and not in the 9-ticket AC; an in-process LRU behind an interface is smaller and graduates to Redis cheaply when the API goes multi-instance |
| Rewrite `ask()` from scratch as the SM | Clean-slate state machine | Loses the working privacy fence + #67 behaviour and ships one giant un-reviewable PR; growing it stage-by-stage keeps every PR green and each stage independently tested |
| Build it before the doorways | "Recall is the product, do it first" | §02.4: the read path is the sink, built last — fusion needs ≥2 doorways (ADR-0004) and citations need `summary` (#97); building first means mocking its own inputs |
| One LLM call does plan + rerank + answer | Fewer moving parts | Conflates a cheap classifier and an expensive synthesis; §05.9's whole budget logic is "make everything before reconstruct cheap and parallel so the one expensive call is the last" |

## Consequences

**Positive:**
- Recall becomes the specified machine: fusion + cross-encoder kill the "matched a
  word" false friends (the §05.4 worked example), confidence bands make honesty
  structural, and spreading activation recovers associative recalls pure
  similarity never could.
- It is the **integration point** that makes the doorways (#79) and the heat
  engine (#78) pay off, and it is what the Phase 1 exit eval runs against.
- Each of the nine stages is a small interface with a fake, so the whole machine
  is hermetically testable on the #59 seed corpus without hitting a hosted model.
- **Recall-is-rewrite reuses the §04 write path verbatim** (the `memory.touched`
  event) and closes the loop with heat-recompute-on-access (#78) — no new index
  path.
- The privacy fence and the #67 "no citation on don't-know" behaviour are
  **preserved and generalized** (the citation verifier is #67 made structural), not
  regressed.

**Negative / Trade-offs:**
- A new external dependency (the hosted reranker) and a new model-router class —
  cost + latency on the critical (synchronous) path, mitigated by running the
  cross-encoder only on the top ~30.
- Nine stages is real surface area; we accept it as an **XL** issue split into nine
  small PRs rather than one, sequenced so the pipeline builds in order.
- Spreading activation adds latency on misses; bounded at ≤3 iters + a wall-clock
  ceiling so it degrades to an honest miss rather than a timeout.
- The tiny eval is hand-curated and **not** CI-gated in Phase 1 — a deliberate gap
  (#22 is the Phase 2 graduate); a regression between deploys is possible until
  then.

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13; every filed
  ticket carries #73. They also wait on this design issue (#80), the doorways
  (#136/#137/#138), the heat engine (#78, for `δ·heat` and re-warm), and the
  encoder (#97, for `summary`).
- This issue is the body of epic **#13**; the nine tickets are its decomposition.
- The session-cache (open Q2) and a CI eval gate (#22) are explicitly **out of
  these nine tickets** — recorded as deferred, not filed, to respect the AC scope.

## Revisit Trigger

- **Reranker hosted → local:** stand up a local bge-reranker when hosted rerank
  cost or p95 latency on a real corpus breaches budget.
- **Working-set cache in-process → Redis:** swap when the API runs multiple
  instances (in-process cache fragments) or follow-up latency demands it.
- **Tiny eval → CI gate:** graduate to the #22 harness with a CI gate in Phase 2
  (the §13 Phase 2 exit criterion: "no deploy that regresses recall quality").
- **Fusion weights / K:** retune `{α,β,γ,δ}` and `K=60` if the held-out eval shows
  systematic mis-ranking on a query class.
- **Planner classifier → LLM:** upgrade the heuristic planner to a small model if
  query-class misclassification measurably hurts recall.
