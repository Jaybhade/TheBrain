---
name: batch-github-issues
description: >-
  Create a whole batch of well-structured GitHub issues at once from a single
  reviewable plan — with priority/size/scope/module labels, milestones for
  phases, detailed how-to bodies, and "blocked by" sequencing wired between
  them. Use this whenever the user wants to file MULTIPLE issues together: a
  roadmap, a backlog, a sprint, "create issues for what's next", "turn this plan
  into tickets", "open issues for each of these", breaking an epic into tasks,
  or seeding a fresh repo's issue tracker. Reach for it even when the user
  doesn't say the word "batch" but clearly describes more than one issue or a
  set of work items that should each become a ticket.
---

# Batch GitHub Issues

Filing a set of related issues by hand is slow and inconsistent: labels drift,
milestones get forgotten, and the order-of-work that lives in your head never
makes it into the tracker. This skill turns a single **plan file** into a
consistent, fully-labelled, dependency-aware set of GitHub issues in one run.

The plan is the source of truth — it's reviewable before anything is created,
re-runnable if it grows, and it captures the *sequencing* (what must be done
before what) that a flat list of issues loses.

## When to use this

Use it whenever the work is "more than one issue, created together": a roadmap
from a design doc, a backlog, an epic broken into tasks, or seeding a new repo.
For a single one-off issue, just call `gh issue create` directly — the plan
overhead isn't worth it.

## Workflow

1. **Gather the work.** If deriving issues from a codebase or design docs, read
   enough to know what's *not done yet* and roughly in what order. Don't file
   issues for things already built — check the current state first.

2. **Author the plan** as a TOML file (see `references/plan-schema.md` for the
   full schema and `assets/plan.template.toml` for a starting point). Each issue
   gets a stable `key`, a detailed markdown `body` that explains *how* to do the
   work, a set of `labels` from the taxonomy, an optional `milestone`, and a
   `blocked_by` list of other keys. Put the plan somewhere durable in the repo
   (e.g. `.github/issue-plans/<name>.toml`) so it's versioned and re-runnable.

3. **Dry-run and review.** Always show the user what will be created before
   touching the tracker — creating a dozen public issues is hard to undo:

   ```bash
   python .claude/skills/batch-github-issues/scripts/create_issues.py \
     <plan>.toml --dry-run
   ```

   This validates the plan (duplicate keys, dependency cycles, undeclared
   labels/milestones), topologically orders the issues, and prints the batch.
   Share the ordered list with the user and get a yes before creating.

4. **Create.** Drop `--dry-run`. The script ensures every label and milestone
   exists, creates the issues in dependency order, and then wires a
   **🔗 Sequencing** footer into each body with the resolved `#numbers`
   (Blocked by / Blocks). It writes a `<plan>.lock.json` mapping each key to its
   issue number, so a later re-run only creates what's new.

   ```bash
   python .claude/skills/batch-github-issues/scripts/create_issues.py <plan>.toml
   ```

## The label taxonomy ("badges")

Every issue should carry one label from each axis below so the tracker is
filterable and the metadata the user asked for is visible at a glance. Declare
these in the plan's `[[labels]]` section (the script upserts them with colours).
See `references/label-taxonomy.md` for the canonical names, colours, and
descriptions — reuse them rather than inventing new ones, so labels stay
consistent across batches.

- **priority** — `priority: P0` / `P1` / `P2` (how urgent / load-bearing)
- **size** — `size: XS` / `S` / `M` / `L` / `XL` (t-shirt estimate of effort)
- **scope** — `scope: backend` / `frontend` / `mobile` / `infra` / `shared` / `docs`
- **module** — the area of code it touches, e.g. `module: auth`, `module: memory`
- **type** — `type: feature` / `chore` / `bug` / `spike` / `epic`

Milestones carry the **phase** (e.g. "Phase 0 · Prove the loop"), which is the
higher-level grouping above individual issues.

## Writing good issue bodies

The user filing these usually isn't the one implementing them, so the body must
stand alone. A strong body has: a one-line **goal**, the **why** (what it
unblocks / why now), a **How to do it** section with concrete steps and the
files/commands involved, and a checklist of **acceptance criteria**. Reference
the design docs or code paths by path so the implementer can jump straight in.
`references/plan-schema.md` shows a fully-worked example body.

## Notes

- Requires an authenticated `gh` CLI and Python 3.11+ (uses stdlib `tomllib`).
- The script is idempotent via the lock file; deleting a key from the lock file
  (or the issue) lets it be recreated on the next run.
- Sequencing is expressed in issue bodies (GitHub has no native "blocked by"),
  plus milestones for phases. This keeps it portable and visible in the UI.
