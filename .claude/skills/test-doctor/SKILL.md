---
name: test-doctor
description: >-
  Diagnose and fix a broken or flaky TheBrain test environment instead of
  debugging phantom code bugs: shared thebrain_test DB drift under parallel
  migrations ("column already exists", migration hash mismatch), bare worktrees
  missing node_modules/.env, wall-clock flakes, hanging Vitest runs, and
  migration numbering collisions. Use this whenever tests fail for reasons that
  smell environmental — "tests were green and now aren't", "migration failed",
  "column already exists", "cannot find module", "DATABASE_URL is not set",
  "the test suite hangs", "this test is flaky" — especially inside a worktree
  or during a parallel fix-issue run.
---

# Test Doctor — is it the code, or the environment?

Most "test failures" during parallel-agent work on TheBrain are not code bugs. They are
one of five known environmental failures, each with a deterministic fix. Debugging them
as code bugs has cost 30–60 minutes per incident; running the checks below takes two.

**Prime directive: diagnose before touching code.** If a failure matches a signature
here, apply the environmental fix and re-run *before* editing any source file.

## The triage ladder

Work top to bottom; stop at the first match.

### 1 · Bare worktree (module/env failures)

**Signatures:** `Cannot find module …`, `ERR_MODULE_NOT_FOUND` on packages that
obviously exist, `DATABASE_URL is not set`, zod env-parse failure on boot, `vitest:
command not found`.

**Cause:** fresh git worktrees have **no `node_modules` and no `.env`** (both are
gitignored).

**Fix:**

```bash
cd <worktree>
pnpm install
cp /Users/jayeshbhade/Downloads/TheBrain/.env .env
cp /Users/jayeshbhade/Downloads/TheBrain/apps/api/.env apps/api/.env 2>/dev/null || true
```

Then re-run. Never "fix" import paths in response to module-not-found in a worktree
that hasn't been bootstrapped.

### 2 · Shared test-DB drift (migration failures)

**Signatures:** `column "…" already exists`, `relation "…" already exists`, Drizzle
migration hash mismatch in global setup, `migrate()` dying on a migration that looks
fine.

**Cause:** every checkout and worktree migrates the **same** `thebrain_test` database
(name derived from `DATABASE_URL` + `_test`). A sibling worktree applied an overlapping
or same-numbered migration; the DB now matches nobody's journal.

**Fix — don't archaeologize, rebuild.** The test DB is disposable by design (global
setup recreates and migrates it):

```bash
docker exec thebrain-postgres-1 psql -U thebrain -d thebrain -c \
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'thebrain_test';"
docker exec thebrain-postgres-1 psql -U thebrain -d thebrain -c \
  "DROP DATABASE IF EXISTS thebrain_test;"
pnpm --filter @thebrain/api test   # global-setup recreates + migrates
```

This is the **only** database this skill is allowed to drop. Anything else → ask the user.

### 3 · Migration numbering collision (after main moved)

**Signatures:** rebuild in step 2 *still* fails; two migrations share a number/prefix;
Drizzle journal (`apps/api/drizzle/meta/_journal.json`) conflicts after a rebase; your
branch adds `00NN_*.sql` and main now also has `00NN_*.sql`.

**Cause:** you generated a migration while a sibling merged one with the same number.

**Fix:** regenerate yours on top of current main — rebase onto `origin/main`, delete
*your* migration + its journal entry, re-run `pnpm --filter @thebrain/api db:generate`
(and re-apply any hand-written SQL into the new file), then step 2 to rebuild the test
DB. Never renumber a migration that has already merged to main.

### 4 · Wall-clock and ordering flakes

**Signatures:** a time/heat/tier/notification test that passes alone but fails in the
suite, or passes today and fails tomorrow; assertions off by tiny decay amounts;
quiet-hours/digest tests failing only at certain times of day.

**Cause & fix table:**

| Smell | Fix |
| --- | --- |
| Test computes expectations from `new Date()` / `Date.now()` | Inject a frozen `now: Date` — every time-dependent function in this repo takes one. Follow `packages/core/src/heat.test.ts`. |
| Reminder/notification test flakes by time of day | Use `forceDaytimeTz()` (see `apps/api/test/api.integration.test.ts`) so quiet-hours never triggers. |
| Budget/reset logic flakes | Pin the anchor explicitly in the future (e.g. `budget_reset_at`) — this exact flake was fixed in #189; copy that pattern. |
| Test depends on another file's data | Illegal — each file's `beforeEach` truncates all tables. Create your own users/memories via `registerAndLogin()` + capture. |
| "Fixed" by re-enabling file parallelism or reordering | Never. File parallelism is deliberately disabled (TRUNCATE races on the shared DB). |

### 5 · Hangs and leaked handles

**Signatures:** Vitest finishes tests but the process never exits; suite stalls waiting
for encode/reminder state.

**Causes & fixes:**
- The global setup starts **real pg-boss workers**; a test that enqueues work must poll
  for its observable outcome (e.g. `encode_state = 'encoded'`), not `setTimeout`-sleep.
- A hang at exit usually means something opened its own DB pool or pg-boss instance
  instead of the shared ones — new code must reuse the singletons; the global-setup
  teardown only stops what it started.
- Postgres itself down? `docker compose ps` → if unhealthy, `pnpm infra:up` (the `dev`
  skill's step 2 has the health-poll).

### 6 · Only now is it a code bug

If nothing above matches — the failure reproduces in a bootstrapped worktree, on a
freshly rebuilt test DB, with injected clocks — treat it as a real regression: bisect
against `origin/main`, and check whether a sibling's freshly-merged PR changed the
contract your code assumed (run `git log origin/main --oneline -10` and read anything
touching your module).

## Report

State what was wrong in environment terms, what you did, and the proof:

```
TEST-DOCTOR: worktree lacked node_modules/.env (bootstrapped) + thebrain_test drifted
(dropped, rebuilt by global-setup). Re-run: 81/81 green. No source files changed.
```

If you *did* end up changing source, say explicitly why the environment was ruled out.

## Guardrails

- Drop **only** `thebrain_test`. Dropping/wiping `thebrain` (dev data) or running
  `docker compose down -v` requires the user's explicit go-ahead.
- Never delete or renumber migrations that exist on `origin/main`.
- Never weaken a test (longer timeouts, `.skip`, broader assertions) to make it pass —
  that hides the drift this skill exists to fix. De-flaking means removing the
  nondeterminism, not the assertion.
