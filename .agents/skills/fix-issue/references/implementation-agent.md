# Implementation subagent

Spawn this with the Agent tool using `isolation: "worktree"` so the agent works
on an isolated copy of the repo and parallel runs can't collide. The agent's
final message should report what changed, what tests were added, and the verify
results — you'll fold that into the PR body.

## Prompt template

Fill in the placeholders and pass as the agent prompt:

```
You are implementing GitHub issue #<n> for <repo>. You are on branch <branch>
in an isolated worktree. Implement the issue end to end, test-first.

ISSUE TITLE: <title>

ISSUE BODY:
<paste the full issue body — the "How to do it" steps and "Acceptance criteria"
are your spec>

How to work:
1. Read the relevant code first (the issue references concrete files/paths).
2. Follow TDD red → green → refactor, one acceptance criterion at a time:
   - Write a test that encodes the criterion; run it; watch it FAIL (red).
   - Write the minimum code to make it pass (green).
   - Refactor with the test as a safety net.
   For criteria that aren't unit-testable (Dockerfiles, CI, config, docs), verify
   the real way — run the build/container/endpoint — and note that evidence
   instead of writing a contrived test. Don't fake tests.
3. Match the surrounding code's style and conventions. Keep the change scoped to
   this issue; if you discover out-of-scope work, note it, don't do it.
4. Before finishing, run the repo gates that apply: `pnpm type-check`, `pnpm
   lint`, `pnpm build`, `pnpm test`. Everything must be green.
5. Commit with a Conventional Commit message referencing the issue, e.g.
   `feat(persistence): add Drizzle schema and migrations (#<n>)`.

Report back:
- Files changed and why (one line each).
- Tests added and which acceptance criterion each one covers.
- The verify output (type-check/lint/build/test) — paste the summary lines.
- Any acceptance criterion you could NOT satisfy, and why.
- Anything out-of-scope you noticed.
```

## After the agent returns

- Read its report; sanity-check the diff (`git -C <worktree> diff main`).
- If gates aren't green or a criterion is unmet, send it back with specifics
  rather than shipping a half-done PR.
- The worktree is auto-removed if unchanged; once you've pushed the branch, the
  commits live on the branch regardless.
