---
name: ship
description: >-
  Take an open TheBrain branch or PR to merged-on-main reliably, working around
  this repo's real merge quirks: GitHub auto-merge is disabled (so `--auto`
  errors or silently merges instantly), the verify CI check is not required,
  and stacked PRs fold into their base branch. Use this whenever a PR or branch
  needs to land — "merge this PR", "land the branch", "ship it", the final step
  of a fix-issue run, or when `gh pr merge --auto` just failed with
  "Auto merge is not allowed for this repository".
---

# Ship — land a PR on main without the known traps

Merging on this repo looks simple and isn't. Three properties interact badly:

1. **GitHub auto-merge is disabled** (`enablePullRequestAutoMerge` off). So
   `gh pr merge --auto` **errors** whenever the PR isn't instantly mergeable
   (`mergeStateStatus: UNSTABLE` while CI runs) — and when the PR *is* instantly
   mergeable, `--auto` **silently merges on the spot** instead of arming anything.
2. **The `verify` CI check is not required.** A direct merge can land on main before
   CI finishes. Green must be confirmed, not assumed.
3. **Non-main bases have no protection at all.** A stacked PR merges instantly into its
   parent branch, silently growing the parent's PR to cover two issues.

This skill is the one correct sequence. Use it instead of hand-rolled
`gh pr merge` calls, including inside fix-issue loops.

## Inputs

- **A PR number or URL** → ship that PR.
- **A branch name** (or nothing, on a `fix/*` branch) → find its open PR
  (`gh pr list --head <branch>`); if none exists, this is the wrong skill — open the PR
  first per the fix-issue flow, then ship.

## Workflow

### 1 · Pre-merge gate (all must pass before any merge command)

```bash
gh pr view <n> -R <repo> --json number,title,baseRefName,headRefName,state,mergeable,mergeStateStatus,statusCheckRollup,body
```

- [ ] **`baseRefName` is `main`.** If not, it's a stack → **stop.** Merging folds this
  work into the parent branch (failure mode M5). Either retarget
  (`gh pr edit <n> --base main` after confirming the diff stands alone) or ship the
  parent instead — and disclose the stack in the parent's body.
- [ ] **`state` is `OPEN`** and the linked issue is still open with no *other* merged PR
  for it (`gh pr list --search "<issue> in:title" --state all`) — parallel agents may
  have landed it already; if so, close this PR as duplicate instead of merging.
- [ ] **The body contains `Closes #<n>`** — this is what auto-closes the issue; without
  it "done" never registers on the tracker. Fix with `gh pr edit` if missing.
- [ ] **Title** is `type(scope): summary (#<issue>)` (Conventional Commit; it becomes
  main's history line).
- [ ] **Fresh-base sanity:** `git fetch origin && git diff origin/main...origin/<head>`
  — only this issue's files; no already-merged work reappearing as additions (the
  stale-base smell → rebase on `origin/main` and re-verify before shipping).
- [ ] **Local gates were green** on the current base (type-check / lint / build / test).
  If main moved since they ran, rebase and re-run — CI is not required, so local green
  is the real gate.

### 2 · Wait until actually mergeable, then merge — never `--auto`

```bash
# Poll (≤10 min, ~20s interval; on UNSTABLE just keep waiting for CI):
gh pr view <n> -R <repo> --json mergeable,mergeStateStatus
```

Proceed when `mergeable == "MERGEABLE"`. Then:

```bash
gh pr merge <n> -R <repo> --squash --delete-branch
```

- `CONFLICTING` → `git fetch origin && git rebase origin/main` on the head branch, fix,
  re-run gates, push, re-poll. **Never** resolve by merging main into the branch with
  `-X ours`, and never force anything.
- `UNSTABLE` for >10 min → check the CI run (`gh run list --branch <head>`); if CI is
  legitimately red, this PR is not shippable — back to fixing, not to merging.
- **Merge command denied by the permission layer** → the work is safe: leave the PR
  open, ensure `status: in-review` is on the issue, tell the user it needs a human
  merge (or a `Bash(gh pr merge:*)` allow-rule), and **do not retry the command**.

### 3 · Post-merge (merging is not done; done is verified-and-synced)

```bash
gh pr view <n> -R <repo> --json state,mergedAt        # state == MERGED
gh issue view <issue> -R <repo> --json state          # state == CLOSED (Closes # worked)
gh run list -R <repo> --branch main --limit 1         # CI on the squash commit
```

- **Issue didn't close?** The `Closes #` link failed — close it manually with a comment
  linking the PR.
- **CI on main red?** Because `verify` isn't required, the merge already landed — this
  is now a P0 regression on main. Stop other work, diagnose (test-doctor if it smells
  environmental), and fix-forward with a new PR. Say plainly that main is red.
- **Sync your view of main** before touching the next issue: `git fetch origin`, and
  fast-forward local main only if the shared checkout is clean and on main (otherwise
  keep working against `origin/main`). This is what protects the *next* branch from the
  stale-base revert (M1).
- Report: merged PR number, closed issue number, main CI status, one line each.

## Guardrails

- Never `--auto`, never `--admin`, never merge with `baseRefName != main` silently,
  never force-push over a conflict.
- One PR per ship. If the user hands you several, ship serially with the full
  post-merge check between — each merge moves main under the next PR.
- If required checks are ever enabled on this repo later, this skill still works: the
  poll simply waits for them; the explicit post-merge CI check becomes redundant but
  harmless.
