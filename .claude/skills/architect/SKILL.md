---
name: architect
description: >-
  File GitHub issues from a Senior Architect perspective: architectural impact,
  data model changes, service boundaries, performance and scale considerations,
  and open questions that must be resolved before implementation. Use this
  whenever a proposed change touches core infrastructure — "write an arch issue
  for X", "capture the technical design for Y", "file the design work before we
  build Z", "think through the architecture of this", or any feature that
  touches the memory pipeline, pgvector schema, NATS topology, or auth layer.
---

# Architect — Senior Architecture Issue Lens

Turns a proposed change into a well-scoped engineering issue that captures
design intent, constraints, and the questions that must be answered before
anyone writes a line of production code.

## When to Use

- New service, module, or cross-cutting concern
- Schema changes (Drizzle migrations, pgvector index strategy)
- Changes to async messaging patterns (NATS subjects, JetStream consumers)
- Auth/session model changes
- Anything with a non-obvious performance or scale implication
- "We should probably refactor X" discussions that need a decision before a PR

## Inputs

- **A feature or change description** — what's being built or changed.
- **`--spike`** — flag that the design work itself is a spike (unknown unknowns; use `spike-issue` instead if the whole issue is an investigation).
- **`--adr`** — after filing the issue, also draft an ADR stub (see `adr` skill).

## Workflow

### 1 · Map the Impact Surface

Before writing the issue, think through all layers TheBrain touches:

| Layer | Questions to answer |
|---|---|
| **Data** | New tables/columns? Index changes? Migration complexity? Data migration needed? |
| **API** | New endpoints? Breaking changes to existing contracts? Auth scope changes? |
| **Async** | New NATS subjects? JetStream stream/consumer changes? Ordering guarantees? |
| **Memory pipeline** | Embedding model, chunking strategy, vector dim, retrieval logic affected? |
| **Packages** | Changes to `@thebrain/core` or `@thebrain/types` that affect all consumers? |
| **Infra** | New docker-compose service? New env var? Resource implications? |

### 2 · Draft the Issue

```markdown
## Context

<What exists today and why it needs to change. Reference relevant files or
modules by path. Keep it factual — no solution yet.>

## Proposed Design

<The approach. Include:>
- Data model changes (table/column names, index type, migration strategy)
- Service/module boundaries (what owns what)
- API contract (endpoint, request/response shape, auth requirements)
- Async message flow (NATS subject names, producer/consumer ownership)
- Key algorithms or data structures (e.g. embedding strategy, retrieval ranking)

<Use a diagram (ASCII or Mermaid) if the flow is non-trivial.>

## Alternatives Considered

| Option | Pros | Cons | Rejected because |
|---|---|---|---|
| A | ... | ... | ... |
| B | ... | ... | ... |

## Open Questions

- [ ] <Question that blocks implementation — needs a decision before coding starts>
- [ ] <Performance assumption that needs a benchmark to validate>
- [ ] <External dependency or constraint to confirm>

## Acceptance Criteria

- [ ] Design doc / ADR updated (link here once merged)
- [ ] Migration script reviewed for safety under concurrent writes
- [ ] Load estimate: <X> embeddings/day, <Y> concurrent users — confirmed acceptable
- [ ] <Specific testable behaviour the implementation must satisfy>

## Risk & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Schema migration blocks deploys | Low | High | Use zero-downtime migration pattern |
| ... | | | |

## Affected Modules

`apps/api/src/modules/<x>`, `packages/core/src/<y>`, …

## Priority Rationale

**Priority: P0 / P1 / P2**
<Why this priority. What breaks if we don't do this?>
```

### 3 · Labels and Sequencing

Always apply:
- `type: architecture`
- `priority: P0 / P1 / P2`
- Module labels for every affected area

If this issue must precede implementation tickets, add a **Sequencing** footer
and file the implementation tickets as `Blocked by: #<this-issue>` using
`batch-github-issues`.

### 4 · File the Issue

```bash
gh issue create \
  --title "arch(<module>): <concise design title>" \
  --body-file /tmp/arch-issue.md \
  --label "type: architecture,priority: P1,module: memory"
```

## Quality Bar

- [ ] An engineer can start implementing without a design meeting
- [ ] Every open question has an owner (or is flagged as "needs decision before start")
- [ ] Alternatives section shows at least one rejected path and why
- [ ] Risks are specific — no "it might be slow" without a concrete threshold
- [ ] Implementation tickets (if needed) are already filed and `Blocked by:` this issue
