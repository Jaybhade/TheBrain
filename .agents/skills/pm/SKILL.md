---
name: pm
description: >-
  File GitHub issues from a Product Manager perspective: user story format,
  clear acceptance criteria tied to user value, priority rationale, and success
  metrics. Use this whenever the user wants to capture a feature request, UX
  gap, or roadmap item as a well-formed issue — "write a PM issue for X",
  "file this as a feature request", "turn this user feedback into an issue",
  "add this to the backlog", or "write a proper issue for this idea".
---

# PM — Product Manager Issue Lens

Translates ideas, user feedback, and product goals into well-structured GitHub
issues that engineers can act on without a follow-up meeting.

## Inputs

- **A topic or idea** (free text) — describe what the user wants or what's broken.
- **`--priority P0|P1|P2`** — override the priority judgement (default: inferred).
- **`--epic <issue-n>`** — link this issue as a child of an existing epic.

## Workflow

### 1 · Understand the Problem

Before writing anything, ask (or infer from context):

1. **Who** is affected? (end user, admin, developer using the API?)
2. **What** are they trying to do, and what's stopping them?
3. **Why** does it matter? (frequency, severity, business impact)
4. **What does "done" look like** from the user's point of view?

If the input is too vague to answer these, ask one clarifying question — not four.

### 2 · Draft the Issue

Structure every issue with exactly these sections:

```markdown
## Problem

<One paragraph. Who experiences it, when, and what goes wrong. No solution yet.>

## User Story

As a **<persona>**, I want to **<action>**, so that **<outcome>**.

## Acceptance Criteria

- [ ] <Specific, testable, user-visible behaviour — not implementation steps>
- [ ] <Each criterion maps to one observable outcome>
- [ ] <Cover the happy path, then edge cases that matter>

## Out of Scope

- <What this issue explicitly does NOT cover — prevents scope creep>

## Success Metrics

- <How will we know this worked? Quantitative where possible.>
- <e.g. "Memory recall latency < 500 ms on p95", "Zero support tickets about X">

## Priority Rationale

**Priority: P0 / P1 / P2**

<One sentence explaining why. Reference user impact, frequency, or strategic fit.>
```

### 3 · Assign Labels and Metadata

Apply labels from the repo taxonomy:

- `type: feature` — new capability
- `type: bug` — broken behaviour (prefer a separate bug template for pure bugs)
- `type: ux` — UX/flow improvement with no new backend logic
- `priority: P0` / `priority: P1` / `priority: P2`
- Module label if clear: `module: memory`, `module: auth`, `module: admin`, `module: api`, `module: mobile`

If this is a child of an epic, add a **Sequencing** footer:

```markdown
---
🔗 **Sequencing**
Part of: #<epic-n>
Blocked by: #<n> (if applicable)
```

### 4 · File the Issue

Use `batch-github-issues` if filing more than one. For a single issue:

```bash
gh issue create \
  --title "<type>(<module>): <concise imperative title>" \
  --body-file /tmp/issue-body.md \
  --label "type: feature,priority: P1,module: memory"
```

Confirm the URL with the user after filing.

## Quality Bar

A good PM issue passes this checklist before filing:

- [ ] An engineer can estimate it without talking to you first
- [ ] Every acceptance criterion is falsifiable (you can write a test or check a UI)
- [ ] "Out of scope" prevents at least one obvious misunderstanding
- [ ] The priority label matches the rationale — no P0 for nice-to-haves
