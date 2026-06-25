# Plan schema (TOML)

A plan is a single TOML file with four sections: `[meta]`, `[[labels]]`,
`[[milestones]]`, and `[[issues]]`. The script reads it, validates it,
topologically sorts the issues by `blocked_by`, and creates them.

## `[meta]` (optional)

```toml
[meta]
repo = "owner/name"   # optional; defaults to --repo, then the current repo
```

## `[[labels]]` — repeatable

Each label is upserted (created or recoloured) before issues are filed.

```toml
[[labels]]
name = "priority: P0"
color = "b60205"          # hex without '#'
description = "Must-have. Blocks the critical path."
```

## `[[milestones]]` — repeatable

Milestones carry the phase grouping. Created if missing (matched by title).

```toml
[[milestones]]
title = "Phase 0 · Prove the loop"
description = "Capture → store → ask → one reminder."
# due_on = "2026-08-15T00:00:00Z"   # optional ISO-8601
```

## `[[issues]]` — repeatable

```toml
[[issues]]
key = "db-foundation"                 # stable id, used for sequencing + the lock file
title = "Persist data in Postgres"
milestone = "Phase 0 · Prove the loop"
labels = [
  "priority: P0", "size: M", "scope: backend",
  "module: persistence", "type: feature",
]
blocked_by = []                       # list of other issue keys; [] if none
body = """
**Goal:** one-line statement of the outcome.

**Why now:** what this unblocks / why it's in this phase.

## How to do it
1. Concrete step, naming the files/commands involved
   (`apps/api/src/...`, `gh ...`).
2. Next step.

## Acceptance criteria
- [ ] Verifiable outcome 1
- [ ] Verifiable outcome 2
"""
```

### Field reference

| field | required | notes |
| --- | --- | --- |
| `key` | yes | Unique within the plan. Used by `blocked_by` and the lock file. |
| `title` | yes | Issue title. |
| `body` | yes | Markdown. Use a multi-line TOML string (`"""…"""`). |
| `labels` | recommended | One per axis (priority/size/scope/module/type). |
| `milestone` | optional | Must match a declared milestone title. |
| `blocked_by` | optional | List of keys that must be done first. Drives ordering + the 🔗 Sequencing footer. |

## How sequencing renders

The script appends a footer to each issue body once all numbers are known:

```
---

### 🔗 Sequencing
- ⛔ **Blocked by:** #4, #5 — do these first.
- 🚧 **Blocks:** #12 — these wait on this one.
```

`blocked_by` is what you declare; `Blocks` is computed as its inverse. A
dependency cycle is a hard error (the script names the cycle).

## Idempotency

After creating, the script writes `<plan>.lock.json`:

```json
{ "db-foundation": { "number": 1, "url": "https://…/issues/1", "title": "…" } }
```

Re-running skips keys already in the lock file and only creates new issues, then
re-wires the sequencing footers. To recreate an issue, remove its key from the
lock file (and close/delete the old issue).
