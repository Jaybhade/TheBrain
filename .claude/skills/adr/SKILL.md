---
name: adr
description: >-
  Create an Architecture Decision Record (ADR) that captures a technical
  decision that has been made or is being made — what was decided, why, what
  alternatives were considered, and what the consequences are. Use this whenever
  a significant architectural choice should be recorded permanently so it's not
  relitigated later — "write an ADR for X", "document why we chose Y", "record
  this decision", "create an ADR", or "why did we pick Z" when the answer
  doesn't exist yet in writing.
---

# ADR — Architecture Decision Record

Captures a technical decision so future team members understand *why* things
are the way they are — and don't accidentally reverse a good decision because
the reasoning was lost.

## When to Write an ADR

Write one when:
- A significant technical choice was made (or is about to be made)
- The decision involved real trade-offs — not "obviously correct"
- People are likely to question it later ("why aren't we using X?")
- The decision affects multiple services, the data model, or long-term maintainability

Don't write one for:
- Trivial choices ("we used `pino` because it's fast" — just use it)
- Decisions that will obviously be revisited soon
- Implementation details that belong in code comments

## TheBrain ADR Candidates

| Decision area | Example |
|---|---|
| Database | pgvector over Qdrant/Pinecone for vector storage |
| Messaging | NATS JetStream over Kafka/SQS for async events |
| Embedding | VoyageAI vs OpenAI as default embedding provider |
| Auth | JWT (access + refresh) over session cookies |
| Monorepo | Turborepo + pnpm workspaces over Nx or separate repos |
| LLM | Claude as the default LLM provider |
| ORM | Drizzle over Prisma for type-safe DB access |

## Workflow

### 1 · Locate or Create the ADR Directory

```bash
ls architecture/decisions/ 2>/dev/null || mkdir -p architecture/decisions
ls architecture/decisions/ | sort | tail -5   # find the last ADR number
```

ADR files live in `architecture/decisions/` and are numbered sequentially:
`0001-use-pgvector.md`, `0002-use-nats-jetstream.md`, etc.

### 2 · Draft the ADR

```markdown
# ADR-<NNNN>: <Title — imperative, concise>

**Date:** <YYYY-MM-DD>
**Status:** Proposed | Accepted | Deprecated | Superseded by ADR-<N>
**Deciders:** <Names or roles — who made or ratified this decision>

---

## Context

<The situation that forced a decision. What problem were we solving?
What constraints existed (time, cost, team size, existing stack)?
What was the technical landscape at the time?>

## Decision

<What we decided. One clear statement.>

**We will use <X> because <Y>.**

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| <Alt A> | <Its appeal> | <The specific reason it lost> |
| <Alt B> | <Its appeal> | <The specific reason it lost> |

## Consequences

**Positive:**
- <Benefit 1>
- <Benefit 2>

**Negative / Trade-offs:**
- <Cost or constraint this decision imposes>
- <What becomes harder because of this choice>

**Neutral / Worth noting:**
- <Context for future readers — "this made sense at N users; revisit at 10N">

## Revisit Trigger

<Optional. Conditions under which this decision should be re-evaluated.>
<e.g. "If we exceed 10M stored memories and p95 recall > 500 ms, revisit vector DB choice.">
```

### 3 · File the ADR

Write the file to `architecture/decisions/<NNNN>-<slug>.md`:

```bash
# Example
cat > architecture/decisions/0003-use-drizzle-orm.md << 'EOF'
# ADR-0003: Use Drizzle ORM for database access
...
EOF
```

Then commit it:

```bash
git add architecture/decisions/<file>
git commit -m "docs(adr): ADR-<NNNN> — <title>"
```

### 4 · Link from Related Issues

If this ADR was produced by a spike or architect issue, update those issues with
a comment linking to the ADR file. If the decision supersedes an older ADR,
update the old file's **Status** to `Superseded by ADR-<NNNN>`.

## ADR Lifecycle

```
Proposed → Accepted → (Deprecated | Superseded)
```

- **Proposed** — drafted, under discussion
- **Accepted** — team agreed, in effect
- **Deprecated** — no longer applies (technology removed, etc.)
- **Superseded** — replaced by a newer ADR (link to it)

Never delete an ADR — the history of *why* we changed course is as valuable as
the current decision.

## Quality Bar

- [ ] Status is set correctly (not left as "Proposed" after the decision is made)
- [ ] "Alternatives considered" has at least one real alternative — not a strawman
- [ ] "Consequences" is honest about trade-offs — no "only upsides"
- [ ] The decision statement is one clear sentence that could be read in isolation
- [ ] Revisit trigger is set for any time-sensitive or scale-dependent decision
