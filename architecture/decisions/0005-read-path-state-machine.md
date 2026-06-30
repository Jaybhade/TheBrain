# ADR-0005: Recall as a read-path state machine — plan → fuse → rerank → reconstruct → confidence → spread

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #80

---

## Context

Recall today is a faithful **Phase 0 stub**: one vector ANN call, a flat filter,
one LLM answer. In [`memory.service.ts`](../../apps/api/src/modules/memory/memory.service.ts)
`recall()` calls `searchByVector`, drops everything below
`RECALL_MIN_SCORE = 0.4`, grounds an LLM answer in the surviving public hits,
verifies citations resolve (`selectCitations`, the #67 fix), and reports
`confidence = top cosine`. There is **no planner, no fan-out, no fusion, no
reranker, no confidence model, and no miss-loop** — the single similarity floor is
the entire decision surface.

[§05 (the read path)](../mnemo-deep-dive/05-read-path.html) specifies a state
machine: **plan → parallel fan-out → fuse (RRF) → rerank (cross-encoder × heat) →
reconstruct (cited) → confidence gate → (on miss) spreading activation**, and
every successful recall is itself a small write (re-warm + optional summary
rewrite). This is epic **#13** and the **integration point of Phase 1** — §02.4's
P07 sink, built after its inputs exist.

Its inputs now exist. ADR-0004 (#79) built the three missing doorways (keyword,
temporal, graph) as pure repository retrievers returning normalized
`[{objectId, score, …}]`, and **deliberately deferred fusion/rerank/planner/
spreading-activation to this issue**. ADR-0001 (#74) gives `summary` (grounding +
cross-encoder input) and `entities[]` (the graph seed); ADR-0003 (#78) gives the
per-tier `heat` the `δ·heat` term reads. This ADR records the state-machine design
and **resolves #80's three open questions** so the implementation tickets can be
filed (gated on the Phase 0 exit, #73).

## Decision

**We will replace the linear `recall()` stub with a recall state machine that
plans the route, fans out across the ADR-0004 doorways in parallel under a
budget, fuses with Reciprocal Rank Fusion, reranks the shortlist with a
cross-encoder plus a `δ·heat` nudge, reconstructs a citation-grounded answer,
gates it through §05.6 confidence bands, and on a low-confidence miss loops once
through bounded spreading activation — then re-warms what it touched.** The
machine is a plain in-process orchestration over the existing module (no LangGraph
runtime dependency in Phase 1 — the "state machine" is the control flow, not a new
framework); each node is an independently-testable unit on the #59 seed corpus.

```
 query (+ optional session ctx)
   │
   ▼  ① planner: classify LOOKUP|TEMPORAL|SUMMARIZE|OPEN → {doorways, per-k, α/β/γ/δ, budget_ms, reconstruct mode}
   ├───────── fan-out (parallel, budget-capped; a slow doorway is dropped, not awaited) ──────────┐
   │  vector (have)   keyword (ADR-0004)   temporal (ADR-0004)   graph (ADR-0004)                  │
   ▼  ② RRF (K=60) over the heterogeneous lists ◄───────────────────────────────────────────────┘
   ▼  ③ rerank: cross-encoder(query, summary) on top ~30  +  δ·heat  → final order
   ▼  ④ reconstruct: LLM answers ONLY from top-k, every claim cites [m-id]
   ▼  ⑤ citation verifier: strip uncited claims (regenerate or downgrade)
   ▼  ⑥ confidence bands (§05.6): ≥0.75 answer · 0.45–0.75 hedge/clarify · <0.45 honest miss
   │        └─ conf < θ ──► ⑦ spreading activation (≤3 iters): seed partials, 1-hop graph walk,
   │                            widen window, lower θ, re-fuse ──► back to ②
   ▼  ⑧ recall-is-rewrite (async, after answer ships): bump access_count, re-warm heat, opt. summary rewrite
   answer + citations + confidence + used_indexes
```

### The nodes (each becomes one implementation ticket)

1. **Query planner (§05.2):** a fast classifier → a *retrieval plan* — which
   doorways to open, per-doorway `k`, fusion weights `{α,β,γ,δ}`, `budget_ms`, and
   `reconstruct` mode (`single_answer` vs `cluster_summary`). LOOKUP leans
   keyword+vector shallow; TEMPORAL leads with the B-tree (heat de-weighted,
   `δ≈0`); SUMMARIZE widens + clusters; OPEN leads the graph walk. The plan is a
   **budget, not a guess** — retrievers that exceed their slice are cancelled and
   the machine degrades to fewer doorways rather than timing out. This ticket
   introduces the state-machine skeleton the later nodes plug into.
2. **RRF fusion (§05.4):** `rrf(d) = Σ 1/(K + rank_i(d))`, **K=60**, over the
   heterogeneous doorway lists — scale-free, so it never tries to add a cosine to
   a BM25. A doc strong in two lists beats one strong in one.
3. **Cross-encoder rerank + heat bonus (§05.4):** re-score the RRF top ~30 by
   reading `(query, summary)` jointly, then `final = w_rrf·rrf + w_ce·ce + δ·heat`.
   The cross-encoder is the one new model capability — wired as a **fake-by-default
   seam** (see open question 1).
4. **Grounded reconstruction (§05.5):** the LLM answers using **only** the top-k
   evidence list, attaching a `[m-id]` citation to every factual span; verbatim for
   numbers/names, paraphrase-with-attribution otherwise. (Extends today's
   `llm.answer` grounding.)
5. **Citation verifier (§05.5):** confirm every cited id was in the supplied set
   and no claim is uncited; an uncited claim is a hallucination — strip it and
   regenerate, or downgrade. (Hardens today's `selectCitations`.)
6. **Confidence bands (§05.6):** compute confidence from three signals — retrieval
   agreement (does the top hit appear in multiple lists), reranker margin (gap to
   #2), and coverage — and gate: **≥0.75 answer · 0.45–0.75 hedge or single
   clarifying question · <0.45 honest miss, no fabrication.** This **replaces the
   single `RECALL_MIN_SCORE` floor** and subsumes the #67 fix (no citations on a
   sub-threshold "don't know"). Handles the §05.10 ambiguity (clarify) and conflict
   (surface both with timestamps) cases.
7. **Spreading activation (§05.7):** on a miss, seed from the best partial hits,
   walk their graph neighbours one hop (ADR-0004's CTE), widen the temporal window,
   lower thresholds, re-fuse — **bounded to ≤3 iterations and a wall-clock
   ceiling**, stopping the instant confidence clears.
8. **Recall-is-rewrite (§05.8):** after the answer ships (off the latency budget),
   bump `access_count`, refresh `last_accessed_at`, recompute/re-warm `heat`
   (ADR-0003's on-access path), and optionally fold the recall context into
   `summary` (+`version`, append `provenance.history`) — re-entering the write
   path as a `memory.touched` event so the same indexers re-embed/re-tier.
9. **Tiny held-out eval (§13):** a hand-curated question set proving **graph-walk
   recall beats pure-vector** — the Phase 1 exit criterion. The full CI-gated eval
   harness is Phase 2 (epic #22); this is the minimal proof.

## Resolved open questions

### 1 · Cross-encoder reranker provider (hosted vs local) — **a fake-by-default reranker seam; hosted rerank API when keyed; RRF + δ·heat is the no-key Phase 1 baseline**

The cross-encoder is the only genuinely new model dependency in the read path, and
§05.4 is explicit that it runs **only on the ~30-doc shortlist**, never the corpus.
Rather than hard-wire a vendor or stand up a local model server day one, we add a
**reranker seam** mirroring the existing embedding/LLM seams
(`apps/api/src/modules/memory/{embedding,llm}/`): fake/deterministic by default so
**CI stays offline**, a **hosted rerank API** (bge-reranker-class, e.g. Voyage
`rerank` — we already route embeddings through Voyage) when an API key is present,
routed through the model router (#75) as a new capability so cost is governed.
**Crucially, with no reranker the machine still works**: the Phase 1 baseline is
**RRF + `δ·heat`**, and the cross-encoder is a quality refinement layered on top.
This keeps the §02.5-style "emulate-then-graduate" posture ADR-0003/0004 took.
**Revisit** — move to a **local ONNX `bge-reranker`** if hosted rerank latency
(it's in the synchronous budget, §05.9) or per-call cost proves material, or if
privacy (#76) requires the shortlist never leave the box.

### 2 · Working-set session cache (Redis) vs in-process/PG — **in-process for Phase 1; Redis when the API runs multi-instance**

§05.9's Redis working set is a **latency optimization**, not a correctness
requirement — a follow-up question re-runs the plan correctly without it, just
slower. §10.6 ("don't run five datastores day one") and the single-instance Phase
1 API argue against putting Redis on the read path now. **Decision:** a small
**in-process LRU**, keyed by conversation/session, caches the resolved candidate
set + entities for a short TTL; a miss simply re-fans-out. This is a **separate,
lower-priority ticket** (the machine is correct without it), and it shares the
exact revisit trigger as ADR-0002's budget counter: **move to Redis when the API
runs on more than one instance** (a per-instance cache is still correct, just less
effective). Redis already exists as a backing service, so the graduation is config,
not new infrastructure.

### 3 · Multi-turn ask context (#55) — **stays a separate issue; the planner accepts an optional session-context input #55 fills**

Multi-turn conversational recall (#55, with `conversation.ts` already present) and
the read-path SM are **decoupled**: the planner takes an *optional* `session_ctx`
argument (recent entities/topics) that biases doorway selection and seeds the
working-set cache, but the SM does not own conversation state and #55 does not
block this design. #55 wires the conversation history into that input. Folding #55
into the SM would entangle two independently-shippable concerns; keeping the seam
lets either land first. **Revisit** only if the session-context contract proves too
thin for #55's needs.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Keep the single ANN + `RECALL_MIN_SCORE` floor | Already shipped; simplest | The Phase 0 stub — one doorway, no fusion/confidence/miss-loop; the exit gate needs graph-walk to *beat* vector, unmeasurable here |
| Adopt LangGraph (the spec names it) for the graph | Matches the spec's framework | A runtime dependency for control flow that is a handful of in-process `await`s in Phase 1; adopt the *pattern*, not the product — revisit if the graph grows branches a hand-rolled flow can't express |
| Hard-wire a hosted cross-encoder, no seam | One fewer abstraction | Forces a network model dep into CI + a vendor lock for a shortlist rerank; a fake-by-default seam keeps CI offline and lets RRF+heat be the floor |
| Stand up Redis for the working set now | Spec-accurate §05.9 | A latency optimization, not correctness; §10.6 one-Postgres posture — in-process LRU now, Redis at multi-instance |
| Build it as one big "smart recall" LLM call | Less plumbing | Can't test planner/fusion/rerank/confidence in isolation; no budget control; reproduces the §05 anti-pattern the state machine exists to replace |
| Fold multi-turn (#55) in here | "Finish recall once" | Two independently-shippable concerns; entangling them makes both un-reviewable — keep the session-ctx seam instead |

## Consequences

**Positive:**
- Recall stops being a single similarity threshold and becomes the §05 machine:
  the right doorways per query, fused scale-free, reranked by relevance *and*
  warmth, answered with citations, and **honest on a miss** — the product's core
  quality bar.
- Unblocks the Phase 1 exit eval (**graph-walk beats pure-vector on a held-out
  set**) — impossible to even measure with one doorway.
- Closes the loop with the other planes: the `δ·heat` term consumes ADR-0003's
  heat, recall-is-rewrite feeds it back, and the doorways are ADR-0004's retrievers
  behind their `[{objectId, score}]` contract — #80 never learns the graph store
  moved.
- Confidence bands **subsume #67** (no citations on don't-know) and make
  ambiguity → clarify and conflict → surface-both first-class, not afterthoughts.
- Every node is unit-testable on the #59 seed corpus with fake providers, so CI
  stays offline and each ticket ships with a real test.

**Negative / Trade-offs:**
- A cross-encoder, even shortlist-only, adds latency inside the **synchronous**
  budget (§05.9) — mitigated by the fake-default seam + the RRF+heat floor, but the
  hosted path is a real p95 cost to watch.
- More moving parts on the hot path (planner, fusion, rerank, verifier, miss-loop)
  — more to get right; mitigated by per-node tests and budget-bounded degradation.
- Spreading activation, even bounded, can push tail latency toward the §05.9 ~4s
  p95 ceiling on misses; the ≤3-iter + wall-clock cap is the guard.
- Recall-is-rewrite makes reads emit writes (`memory.touched`) — extra write load
  and the explicit stance that a stored `summary` is a living reconstruction, not a
  verbatim record (the raw capture remains ground truth, §04.8).

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13; the filed
  tickets carry #73 as a blocker. They build on #79 (doorways), #74 (`summary`/
  `entities`), and #78 (`heat`) — all closed — and on this design issue (#80) closing.
- **Vault/private gating** on recall (§05.10) is owned by the privacy foundations
  issue (#76, still open) — the reconstruct node filters `isPrivate` today; the
  full unlocked-scope gated recall coordinates with #76, noted but not duplicated here.
- The reranker capability rides the model router (#75) for cost governance, so it
  inherits budget caps and the fake fallback automatically.

## Revisit Trigger

- **Reranker:** go local (ONNX `bge-reranker`) if hosted rerank latency/cost is
  material on a real corpus, or if #76 requires the shortlist never leaves the box.
- **Working-set cache:** move from in-process LRU to Redis when the API runs on
  more than one instance.
- **LangGraph:** adopt the runtime if the recall graph grows conditional branches
  the hand-rolled control flow can no longer express cleanly.
- **Multi-turn:** revisit the session-context contract if #55's needs outgrow it.
- **Eval:** graduate the tiny held-out set to the full CI-gated harness (epic #22)
  in Phase 2.
