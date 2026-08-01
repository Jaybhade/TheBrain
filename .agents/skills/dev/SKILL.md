---
name: dev
description: >-
  Start the TheBrain local development stack: ensure backing services (postgres,
  redis, nats) are healthy via Docker Compose, run pending DB migrations, then
  launch all apps with `pnpm dev`. Use this whenever the user says "start the
  dev server", "spin up the stack", "run the app locally", "get the stack
  running", or anything that means "I want a working local TheBrain".
---

# Dev — Start the Local Stack

Brings up the full TheBrain development environment in the right order:
infra first (Docker), migrations second, apps last (Turbo).

## Inputs

- **No args** — start everything.
- **`--infra-only`** — bring up backing services only; skip migrations and `pnpm dev`.
- **`--skip-migrate`** — skip the migration step (useful when schema is already current).

## Workflow

### 1 · Preflight

Check that Docker is running and that a root `.env` file exists:

```bash
docker info > /dev/null 2>&1 || { echo "Docker is not running. Start Docker Desktop first."; exit 1; }
[ -f .env ] || { echo "No .env found — copy .env.example and fill in secrets."; exit 1; }
```

If either check fails, stop and tell the user what to fix. Don't guess at secrets.

### 2 · Start Backing Services

```bash
pnpm infra:up
```

This starts postgres (pgvector), redis, and nats with `--detach`. All three have
healthchecks defined in `docker-compose.yml`; wait until they're healthy before
continuing:

```bash
docker compose ps --format json | \
  python3 -c "
import json, sys
services = json.load(sys.stdin)
unhealthy = [s['Name'] for s in services if s.get('Health') not in ('healthy', '')]
if unhealthy:
    print('Still starting:', unhealthy)
    sys.exit(1)
"
```

Poll (max 60 s, 5 s interval) until all three report `healthy`. If they don't
become healthy within 60 s, run `pnpm infra:logs` to surface the error and stop.

### 3 · Run Migrations

Unless `--skip-migrate` was passed:

```bash
cd apps/api && pnpm db:migrate
```

If the migration fails, show the error and stop — a mismatched schema will cause
confusing runtime errors.

### 4 · Start Apps

```bash
pnpm dev
```

Turbo starts `api` (`tsx watch`) and `admin` (`next dev`) in parallel. The TUI
shows each app's output. Remind the user of the default URLs:

- **API** — http://localhost:4000
- **Admin** — http://localhost:3000
- **NATS monitoring** — http://localhost:8222

## Troubleshooting

| Symptom | Fix |
|---|---|
| Port already in use | `docker compose down` then retry, or check for a leftover `tsx`/`next` process |
| Migration fails: `relation does not exist` | Postgres volume may be stale — `docker compose down -v && pnpm infra:up` |
| NATS `connection refused` | Give it a few more seconds; NATS can be slow on first pull |
| `pnpm: command not found` | Install: `npm i -g pnpm@10` |

## Stopping

`Ctrl+C` stops the Turbo dev processes. To also tear down infra:

```bash
pnpm infra:down
```

To wipe volumes (full reset):

```bash
docker compose down -v
```
