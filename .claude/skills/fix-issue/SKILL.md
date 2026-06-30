---
name: fix-issue
description: >-
  Autonomously take a GitHub issue from "todo" to a merged pull request: pick the
  work, claim it, implement it test-first (TDD red→green→refactor where it
  applies), verify, open a PR that closes the issue, and merge it — updating
  status labels along the way. Use this whenever the user wants to actually *do* a ticket
  rather than just talk about it: "fix the next issue", "pick up the top
  priority ticket", "work the backlog", "grab issue #12 and implement it",
  "start on the highest-priority unblocked task", "knock out a P0", or hands you
  an issue link and says "do this". If an issue id/URL is given, work that one;
  otherwise auto-select the most important issue that's ready and unclaimed.
---

# Fix Issue

Turn an issue into a merged PR, end to end, without the human babysitting any of
it — which ticket is next, branch hygiene, label bookkeeping, *and the merge*.
The skill **auto-merges the PR it opens** (gated on green local checks and any
required CI), so the loop runs claim → PR → merge → next with no human gate. The
PR + squash-merge history is the audit trail to review *after* the fact, not a
checkpoint to wait on.

The repo already encodes everything needed to choose well: `priority:` labels,
`type: epic`, and a **🔗 Sequencing** footer (`Blocked by: #N`) on each issue. The
skill respects all of it so it never starts work that's blocked or already taken.

## Inputs

- **An explicit issue** (number or URL) → work exactly that one. An explicit ask
  wins, even over priority/sequencing (the human chose it on purpose).
- **Nothing** → auto-select: highest `priority:` (P0 > P1 > P2), among issues
  that are **open, unclaimed, not epics, and ready** (every issue on their
  `Blocked by:` line is closed).

## Workflow

### 1 · Select

Run the picker — it encodes the rules above and prints the choice plus the
branch name to use:

```bash
python .claude/skills/fix-issue/scripts/pick_issue.py [ISSUE] --repo <owner/name>
# add --json to consume it programmatically; --include-epics to allow epics
```

The picker prints a `status` (use `--json` to read it programmatically):

- **`selected`** → proceed to Claim with the chosen issue.
- **`in_flight`** → nothing is ready to start, but work is picked / in-review /
  blocked by still-open issues (or only epics remain). The move is to **wait for
  those to merge or split the epics — do not replan.** Report what's in flight
  and stop this iteration.
- **`backlog_empty`** → no ready unpicked work *and* nothing in flight. The
  backlog is genuinely exhausted. **Do not declare the project done** — "all
  issues closed" ≠ "goal achieved." Jump to **§6 · Replenish the backlog**, then
  re-run the picker.

If it selects an **epic** (only possible with `--include-epics`), stop and tell
the user it should be split first — an epic isn't a single-PR unit of work. If an
explicitly-requested issue is **blocked** (`open_blockers` non-empty) or already
**picked**, surface that and confirm before proceeding.

### 2 · Claim

Make it visibly owned so no one (human or another agent) double-works it:

1. Ensure the status labels exist (idempotent):
   ```bash
   gh label create "status: in-progress" -R <repo> --color d4a72c --description "Picked up, being worked" --force
   gh label create "status: in-review"   -R <repo> --color 0e8a16 --description "PR open, awaiting merge" --force
   ```
2. Label + assign + announce:
   ```bash
   gh issue edit <n> -R <repo> --add-label "status: in-progress" --add-assignee @me
   gh issue comment <n> -R <repo> --body "🤖 Picked up by fix-issue. Working on branch \`<branch>\`."
   ```
3. Branch from an up-to-date `main`:
   ```bash
   git switch main && git pull --ff-only
   git switch -c <branch>   # the picker's suggested fix/<n>-<slug>
   ```

> **⚠ Sync local `main` BEFORE the worktree, every iteration.** A `--auto` squash
> merge lands on the *remote*; your *local* `main` does not move. The next
> worktree (which branches from local `HEAD`) would then be built on a stale base
> and, on merge, **silently revert the issues that merged while you weren't
> looking** — clean CI and all (it only conflicts if the same lines changed).
> This is the single most dangerous failure mode of the loop. So at the start of
> **every** run, before branching/spawning the worktree:
> ```bash
> git fetch origin && git switch main && git pull --ff-only origin main
> ```
> If `pull --ff-only` can't fast-forward, stop and reconcile — never branch off a
> diverged local main. After a PR merges, before the *next* issue, sync again.

### 3 · Implement (test-first, in an isolated worktree)

Spawn an implementation subagent in a **git worktree** so the work is isolated
and the main session stays clean. Hand it the full issue body (it already
contains a *How to do it* section and *acceptance criteria* — those are the
spec). See `references/implementation-agent.md` for the exact prompt to give it.

Because the worktree branches from local `HEAD`, the sync above is what
guarantees it sits on top of everything already merged. After the agent returns,
sanity-check its diff against the *current* `main` (`git -C <worktree> diff main`)
and confirm any issue that merged earlier in the session is still present — if
the agent reports that recently-merged files/symbols "don't exist", that's the
stale-base smell: re-sync and rebuild on current main before pushing.

The discipline is **TDD red → green → refactor**, applied per acceptance
criterion, *because* it forces each criterion to become an executable check
rather than a vibe — and it leaves the PR with tests that prove the issue is
actually done:

- **Red** — write a test that encodes one acceptance criterion and watch it fail.
- **Green** — write the minimum code to make it pass.
- **Refactor** — clean up with the test as a safety net. Repeat for the next criterion.

**When TDD doesn't cleanly apply** (Dockerfiles, CI YAML, config, pure docs, or
when the repo has no test runner yet), don't force a contrived unit test. Instead
verify the criterion the way it's actually checked — run the build, bring the
container up, hit the endpoint — and capture that evidence. Add real tests where
they're meaningful. Say explicitly in the PR which criteria were proven by tests
vs. by running it. Honesty about what's verified beats theatre.

> Bootstrapping note: if the chosen issue *is* the test-harness issue, or no
> runner exists yet, setting up the runner and writing the first failing test IS
> the red step — that's not an exception, it's the start of TDD for the repo.

### 4 · Verify

Nothing ships until the repo's own gates are green. Run what applies:

```bash
pnpm type-check && pnpm lint && pnpm build && pnpm test
```

Map each acceptance-criteria checkbox to the evidence that satisfies it. If
something can't be made green, stop and report — a red build is not "done".

### 5 · Ship and auto-merge

Open the PR, then **auto-merge it** — this is the default, not an optional step.
The issue closes itself via `Closes #<n>`, which is the real "done" signal:

```bash
git push -u origin <branch>
gh pr create -R <repo> --base main --head <branch> \
  --title "<type>(<scope>): <concise summary> (#<n>)" \
  --body-file <pr-body.md>
gh issue edit <n> -R <repo> --remove-label "status: in-progress" --add-label "status: in-review"

# Auto-merge it. --auto merges the moment required CI passes (and immediately if
# main has no required checks). --squash keeps main's history one-commit-per-issue;
# --delete-branch keeps the repo tidy. This is the default action — do NOT stop to
# ask for review first.
gh pr merge <pr> -R <repo> --squash --delete-branch --auto
```

The PR body MUST contain `Closes #<n>` (so the merge auto-closes the issue), a
short summary of the change, and the acceptance-criteria checklist with each item
ticked and a one-line note on how it was verified. Use Conventional Commits for
the title (`feat`, `fix`, `chore`, `test`…).

**Always use `--auto`.** It is the safe form of "merge it": it never bypasses
required status checks (it waits for them, e.g. the CI from issue #11), yet on a
repo with no required checks it merges right away. So the same command is correct
whether or not branch protection is on — prefer it over a bare `gh pr merge`.

If the merge fails because `main` moved on under you, update the branch
(`git fetch origin && git rebase origin/main`), push, and retry — never
force-merge over a conflict.

> **Permission to merge to the default branch is required.** `gh pr merge` pushes
> to `main`, which a harness/permission layer may gate (this is the one step that
> can be denied even though the rest of the loop is autonomous). If the merge is
> denied, the work is NOT lost — the PR is open and labelled `status: in-review`;
> say so plainly, leave it for the human to merge, and continue to the next issue
> rather than retrying the denied command in a loop. To make the loop fully
> hands-off, the user grants a Bash allow-rule for `gh pr merge`.

**"Done" = merged.** Once the squash merge lands, the issue auto-closes (the
`in-review` label rides along on the now-closed issue, which is fine). Report the
merged PR and the closed issue number back to the user. Only commit straight to
`main` instead of this PR flow if the user explicitly asked for that.

### 6 · Replenish the backlog (when the picker says `backlog_empty`)

An empty backlog means the *list* is done, not the *goal*. Before concluding,
run one planning round that asks the **PM** and **architect** lenses to discuss
what's next toward the goal, then file the next tranche of issues. This is what
keeps the loop self-sustaining instead of grinding to a halt.

**Step 1 — re-establish the goal and what's already built.** Read the phase plan
and current state so the new issues are *the right next work*, not noise:
- `architecture/mnemo-deep-dive/13-build-sequence.html` — the phase plan (Phase 0
  prove-the-loop → Phase 1 brain → Phase 2 company) and each phase's **exit
  criteria**. Identify which phase we're in.
- `README.md` + the **closed** issues (`gh issue list --state closed --limit 200`)
  — what's shipped.
- The existing **open epics** and design issues — the work is often already
  framed there, just not split into tickets yet.

**Step 2 — discuss from two lenses (run in parallel).** Spawn two subagents, each
applying one skill's lens, each told the goal + current phase + what's already
built/open, and asked for the *next tranche only* (don't plan the whole cluster):
- a **PM** agent (apply the `pm` skill): the user-facing gaps for this phase's
  goal — user stories, acceptance criteria tied to value, priority, success metric.
- an **architect** agent (apply the `architect` skill): the technical/design and
  sequencing work required — impact surface, data-model/contract changes,
  dependencies, sizing, what must precede what.

**Step 3 — reconcile into one plan.** Merge the two proposals: dedupe, drop
anything already built or already an open issue/epic, wire `blocked_by`
sequencing across both lenses, and **respect §13 phasing** — never pull a later
phase's work forward (e.g. don't file Phase 2 scale/vault work while Phase 1
isn't done). Where a phase is gated on a criterion that isn't code (e.g. the
Phase 0 *dogfood* gate), say so.

**Step 4 — file via `batch-github-issues`.** Author a TOML plan under
`.github/issue-plans/<name>.toml`, **dry-run it, show the user the ordered batch,
and get a yes** before creating (creating issues is outward-facing — never
auto-fire a batch). Then create, commit the plan + lock file.

**Step 5 — resume.** Re-run the picker and continue the loop with the freshest
ready issue.

> **Don't manufacture busywork.** If the planning round honestly finds nothing
> left for the current phase — its exit criteria are met and the next phase is
> gated on something that isn't a ticket (usage/dogfooding, a decision, a user
> count) — say that plainly and stop. A correct "we're done with this phase,
> here's the gate" beats inventing low-value issues to keep the loop fed.

## Guardrails

- One issue per run. Don't batch — each issue gets its own branch + PR.
- Never start a blocked or already-picked issue without the user's say-so.
- If the work balloons past the issue's scope, stop and tell the user — it may
  need splitting (see the batch-github-issues skill to file the follow-ups).
- Leave the issue claimed (`status: in-progress`) if you have to stop midway, and
  say so, so the state reflects reality.
- Replenishment (§6) only fires on `backlog_empty`, plans the **next tranche
  only**, and never creates issues without a dry-run + user confirmation. An
  empty list is not permission to invent Phase 2 work early.
