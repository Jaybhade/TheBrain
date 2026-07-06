---
name: preflight
description: >-
  Reconcile the true state of the repo, tracker, and permissions before starting
  (or looping) any work on TheBrain: safe main sync, in-flight work audit,
  stale-lock detection, worktree inventory, and a loop-permission probe. Use this
  at the start of any work session or /loop, or whenever the user says "sync up",
  "what's the current state", "what's in flight", "preflight", "are we safe to
  start", or before invoking fix-issue in a session that didn't just do this.
  Multiple agents work this repo in parallel — never trust a stale snapshot.
---

# Preflight — trust nothing, reconcile everything

TheBrain is worked by several agents in parallel. The three most expensive failures in
this repo's history — silently reverting merged work from a stale base, double-working
the same issue for ~30 minutes each, and loops that re-pick the same ticket forever —
all begin with *acting on a stale picture of the world*. This skill rebuilds the
picture in ~30 seconds and says plainly whether it's safe to start.

Run it: at session start, at the top of **every** loop iteration, and after any long
implementation step (the world moved while you weren't looking).

## Workflow

### 1 · Where am I, and is it safe to touch?

The shared checkout may be on someone else's branch with uncommitted WIP. Look before
any git operation, and never send git output to `/dev/null`:

```bash
git branch --show-current
git status --porcelain
```

- On a foreign `fix/*` branch, or dirty tree you didn't create → **do not switch, do not
  stash, do not clean.** Note it in the report and work exclusively via worktrees.
- On `main` and clean → you may sync it (step 2, variant A).

### 2 · Sync the view of main

```bash
git fetch origin
```

**Variant A — checkout is on clean main:**

```bash
git switch main && git pull --ff-only origin main
git branch --show-current   # confirm; never assume the switch worked
```

If `--ff-only` refuses, local main has diverged — **stop and report**; never rebase or
reset a shared checkout on your own authority.

**Variant B — checkout is dirty or on a foreign branch:** leave it alone. `origin/main`
is now fresh from the fetch; do everything against it: worktrees branch from
`origin/main`, diffs are `git diff origin/main <branch>`. A stale *local* main is
harmless as long as nothing branches from it.

### 3 · Audit what's in flight

```bash
gh pr list -R <repo> --state open --json number,title,headRefName,baseRefName,mergeStateStatus
gh issue list -R <repo> --state open --label "status: in-progress" --json number,title,assignees
gh issue list -R <repo> --state open --label "status: in-review"   --json number,title
```

Cross-check for the rot that parallel agents leave behind:

- **Open PR whose issue is already closed** → duplicate work happened; flag it.
- **`status: in-progress` issue with no matching branch or PR and no recent activity** →
  probably an abandoned claim (a denied claim step or a killed session). Flag it; only
  the user un-claims someone else's issue.
- **PR whose `baseRefName` is not `main`** → a stack; it will fold into its parent on
  merge (failure mode M5 in CLAUDE.md). Flag it loudly.
- If about to work issue `<n>`: `gh issue view <n> --json state,labels` and
  `gh pr list -R <repo> --search "<n> in:title" --state all --limit 5` — someone may
  have finished it while you were reading this.

### 4 · Check the lock files

Stale lock files have caused duplicate ticket batches. For each plan in
`.github/issue-plans/*.lock.json`, spot-check a couple of mapped issue numbers against
GitHub (`gh issue view <num> --json title`). Also check the reverse: recently created
issues that match a plan's titles but are missing from its lock. Any mismatch →
**never re-run `create_issues.py` until reconciled.**

### 5 · Inventory the worktrees

```bash
git worktree list
ls .claude/worktrees/ 2>/dev/null | wc -l
```

Report the count and any worktrees for branches whose PRs are already merged/closed
(candidates for cleanup). **Do not delete anything** — worktrees may belong to live
sessions; cleanup is a user decision.

### 6 · Probe permissions (only if a loop/unattended run is intended)

The unattended fix-issue loop needs these GitHub writes or it degrades into re-picking
the same issue forever (failure mode M3): `gh issue edit`, `gh issue comment`,
`gh pr create`, `gh pr merge`.

Check `.claude/settings.json` → `permissions.allow` for rules covering them (e.g.
`Bash(gh issue edit:*)`, `Bash(gh issue comment:*)`, `Bash(gh pr create:*)`,
`Bash(gh pr merge:*)`). If absent, tell the user before the loop starts:

> either add the allow-rules (offer to do it via the update-config skill), or run
> attended single iterations — an unattended loop without them will churn.

Do NOT probe by firing real `gh` writes at the repo.

### 7 · Report

End with a compact verdict the next step can act on:

```
PREFLIGHT — <repo> @ <time>
  checkout: main @ <sha> (clean, synced)  |  ⚠ on fix/110-… with 13 dirty files — using origin/main only
  in flight: PR #212 (fix/143-…, base main, CI running) · #145 in-progress (agent-claimed 2h ago)
  anomalies: ⚠ PR #218 base is fix/116-… (stack!) · ⚠ lock phase1-completion.lock.json missing #219
  worktrees: 15 (6 for merged branches — cleanup candidates)
  loop perms: ✗ gh issue edit / gh pr merge not allow-listed
  verdict: SAFE TO START on #146  |  BLOCKED: <reason>
```

## Guardrails

- Preflight is **read-only** apart from fast-forwarding a clean local main. It never
  deletes worktrees, never un-claims issues, never edits lock files, never force-switches.
- A dirty shared checkout is a *finding*, not a problem to fix.
- If anything in the audit contradicts what the user believes (e.g. "issue X is done" but
  the PR never merged), surface that before starting new work.
