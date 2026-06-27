---
name: spike-issue
description: >-
  File a time-boxed technical investigation (spike) issue: what's unknown, what
  questions need answers, what the deliverable is (a decision + written output,
  not shippable code), and a timebox. Use this whenever a decision can't be made
  without first doing research or a proof of concept — "we don't know which
  approach to take", "file a spike for X", "we need to investigate Y before
  building Z", "timebox some research on this", or "we're blocked by an unknown".
---

# Spike Issue — Technical Investigation Lens

A spike is a time-boxed investigation that produces a **decision and a written
output**, not production code. File one when an unknown is large enough to block
or significantly derail an implementation issue.

## When to Use (and When Not To)

**Use** when:
- The right technical approach is genuinely unknown and choosing wrong is expensive
- An external dependency (API, library, service) needs a proof-of-concept before committing
- Performance characteristics need a benchmark to validate an architectural assumption
- Two approaches have unclear trade-offs that need hands-on evidence

**Don't use** when:
- You just need to read the docs — that's research, do it in the implementation ticket
- The answer is obvious after 15 minutes of searching — just answer it inline
- You want to avoid committing to an approach — a spike doesn't replace a decision

## TheBrain-Specific Spike Candidates

| Area | Example spike question |
|---|---|
| **Embeddings** | VoyageAI vs OpenAI embeddings — quality vs cost vs latency for memory recall |
| **Vector search** | pgvector HNSW vs IVFFlat for < 1M memories — recall@10 at target latency |
| **LLM routing** | Claude Haiku vs Groq for real-time memory extraction — cost vs quality |
| **STT** | Whisper local vs cloud API — accuracy, latency, and cost per minute |
| **Mobile sync** | NATS JetStream vs polling for mobile memory sync — battery / reliability |
| **RAG pipeline** | Hybrid retrieval (BM25 + vector) vs pure vector for memory relevance |

## Workflow

### 1 · Frame the Unknown

Articulate exactly what is unknown and why it blocks progress:
- What decision is being deferred until this spike is done?
- What's the cheapest way to get enough information to decide?
- What would make this spike unnecessary? (Sometimes the answer is "just pick one")

### 2 · Draft the Issue

```markdown
## Background

<What we're building, and why we can't proceed without this investigation.
Link to the implementation issue(s) that are blocked.>

## The Unknown

<One clear question. If you have more than one, consider separate spikes.>

**Question:** <e.g. "Is pgvector HNSW fast enough for < 500 ms p95 recall on
1M embeddings, or do we need a dedicated vector DB?">

## What We Already Know

- <Fact / constraint that's already established — don't re-investigate these>
- <e.g. "We're on Postgres 17 with pgvector 0.8 — Qdrant requires a new service">

## Investigation Plan

1. <Concrete step — e.g. "Insert 1M synthetic embeddings into local pgvector">
2. <e.g. "Run k=10 ANN queries at p50/p95/p99 with HNSW ef_search tuning">
3. <e.g. "Repeat with IVFFlat for comparison">
4. <e.g. "Record results in a table: index type × ef_search × recall@10 × latency">

Keep steps concrete enough that someone else could run the investigation if you're
unavailable.

## Timebox

**Max: <N> hours / <N> days**

If the answer isn't clear within the timebox, the deliverable is "here's what we
learned and here's the recommended default assumption to unblock us."

## Deliverable

This spike is done when:

- [ ] The question above has a clear answer (or a documented "best guess" if truly ambiguous)
- [ ] Findings are written up as a comment on this issue (benchmarks, trade-off table, recommendation)
- [ ] A decision is recorded — not just data, but "we will do X because Y"
- [ ] The blocked implementation issue(s) are updated with the decision
- [ ] An ADR is filed if this decision should be recorded permanently (use `adr` skill)

## Acceptance Criteria

- [ ] Written output exists (findings comment) before the issue is closed
- [ ] The implementation ticket that was blocked can now be started
- [ ] No production code merged as part of this spike (proof-of-concept code is fine; it lives in a branch and is deleted or clearly marked experimental)

## Blocked Issues

<List the implementation tickets that are waiting on this spike's outcome.>
```

### 3 · Labels and Timebox Enforcement

- `type: spike`
- `priority: P0 / P1` — a spike blocking a P0 is itself P0
- Set a **due date** or milestone matching the timebox
- Assign to one person — spikes with multiple owners drift

### 4 · File the Issue

```bash
gh issue create \
  --title "spike(<area>): <the question in imperative form>" \
  --body-file /tmp/spike-issue.md \
  --label "type: spike,priority: P1"
```

## Quality Bar

- [ ] One question — not a multi-question research project
- [ ] Timebox is explicit and realistic (not "as long as it takes")
- [ ] Deliverable is a decision + written output, not code
- [ ] Blocked tickets are named — the spike has a clear customer
- [ ] Investigation plan is concrete enough to hand off
