# Phase-1 exit-criterion evidence — graph-walk recall beats pure-vector (#148)

> **Claim (§13 Phase-1 exit gate):** the full read-path machine
> (plan → multi-doorway fan-out → RRF fusion → rerank → confidence → spreading
> activation) recalls answers that a **pure-vector** pass misses, over the #59
> seed corpus.

This is the **minimal, offline proof**. The full CI-gated harness against real
embeddings and a larger adversarial corpus is Phase 2 (epic #22). Reproduce with:

```
pnpm --filter @thebrain/api exec vitest run src/modules/memory/recall/eval
```

The harness (`graph-vs-vector.ts`), the 15 held-out Q/A pairs, and this result
are checked in; the eval is deterministic (fixtures + fake providers, no DB/network).

## Result (recall@5, n = 15 questions; 5 associative)

| metric | pure-vector (offline embedder) | lexical baseline (generous) | full machine |
| --- | --- | --- | --- |
| overall recall@5 | 10.7% | 68.0% | **92.0%** |
| associative recall@5 (n=5) | 32.0% | 4.0% | **76.0%** |
| answer-correct (top-1) | 0.0% | 73.3% | 73.3% |

The full machine **out-recalls the pure-vector doorway by 81 points** overall
(92.0% vs 10.7%), and beats even a *generous* lexical-similarity baseline
(92.0% vs 68.0%). The advantage is **decisive on the associative subset**
(76.0% vs 4.0%), which is the whole point: those answers share an *entity* with
the query but almost none of its *words*, so only the graph doorway + the §05.7
spreading-activation walk reach them.

## How to read the three columns

- **pure-vector (offline embedder)** — the *genuine* offline vector doorway: the
  repo's deterministic `FakeEmbeddingProvider` (hash-based cosine). It only scores
  near-**identical** text highly, so it treats natural-language questions as noise
  — hence ~10% (chance-level) recall. This is the literal "vector-only baseline."
- **lexical baseline (generous)** — a token-overlap (Jaccard) ranker included for
  **fairness**: a *stronger* stand-in for what a real semantic embedder would
  surface, so the comparison isn't against a strawman. It does well on direct
  questions but collapses to **4%** on associative ones — a confident-but-wrong
  surface match ranks lexical decoys and *buries* the graph-linked answer (worse
  than the noise baseline's 32% there).
- **full machine** — vector + keyword + graph doorways → RRF → rerank →
  confidence bands → spreading activation on a miss.

## Honesty / caveats

- **Offline providers.** Real embeddings would lift *both* the vector and lexical
  baselines. What is **provider-independent** is the graph advantage on the
  associative subset: a similarity search of *any* quality cannot follow a graph
  edge to a memory that shares an entity but no words with the query. Quantifying
  the margin against a *real* embedder is Phase-2 work (#22).
- **answer-correct ties (73.3%).** The full machine's win here is **recall** — it
  gets the associative answer into the shortlist. Ranking it #1 needs a real
  cross-encoder; the offline *fake* reranker is itself lexical, so it still ranks
  the lexical decoy first on associative queries. That is expected and honest, and
  is exactly what the Phase-2 hosted reranker addresses.

**Verdict:** the Phase-1 "graph-walk beats vector" exit criterion is met on this
held-out set — decisively against the offline vector doorway, and materially even
against a generous lexical baseline, driven entirely by associative recall.
