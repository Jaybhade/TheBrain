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

Check that Docker is running, and **create the env files if they're missing**
rather than bailing out — a fresh clone ships only `.example` files, so exiting
here is what made a clean checkout unstartable (#315 finding 1):

```bash
docker info > /dev/null 2>&1 || { echo "Docker is not running. Start Docker Desktop first."; exit 1; }
[ -f .env ] || pnpm setup:env
```

`pnpm setup:env` writes `.env`, `apps/api/.env`, and `apps/mobile/.env` from
their examples and generates real JWT secrets. It never overwrites an existing
file, so it's safe to run unconditionally.

Also confirm the Node major version — the repo requires ≥22 (`.nvmrc` pins 22),
and a v20 shell produces opaque runtime failures much later:

```bash
node --version   # must be v22 or newer; `nvm use` if not
```

If Docker isn't running, stop and tell the user. Never hand-write secrets.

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
| `pnpm infra:up` leaves postgres dead while redis+nats run | Another local Postgres owns 5432. Set `POSTGRES_PORT=5433` in `.env` and match the port in `apps/api/.env`'s `DATABASE_URL` |
| Migration fails: `relation does not exist` | Postgres volume may be stale — `docker compose down -v && pnpm infra:up` |
| NATS `connection refused` | Give it a few more seconds; NATS can be slow on first pull |
| `pnpm: command not found` | Install: `npm i -g pnpm@10` |
| `ERR_MODULE_NOT_FOUND: @thebrain/types/dist/index.js` | The shared packages aren't built. `turbo dev` depends on `^build`, so this should be automatic — if it recurs, run `pnpm build` once |
| Admin UI unreachable / `/ops` says "Insufficient role" | A fresh DB has no admins. `pnpm --filter @thebrain/api seed` then `pnpm --filter @thebrain/api promote -- demo@thebrain.dev superadmin` |
| `Unsupported engine` / opaque runtime errors | Wrong Node. `nvm use` (repo pins 22 via `.nvmrc`) |

## Stopping

`Ctrl+C` stops the Turbo dev processes. To also tear down infra:

```bash
pnpm infra:down
```

To wipe volumes (full reset):

```bash
docker compose down -v
```
