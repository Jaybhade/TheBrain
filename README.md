# TheBrain — MNEMO

A personal **memory operating system**: capture a thought, file it by heat, surface it at
the right moment. This is the Turborepo monorepo that implements the architecture in
[`architecture/`](architecture/).

> Four verbs — **capture · remember · inform · ask** — over one memory substrate.
> Every memory carries a recomputed **heat** score that decides its storage tier and recall rank.

## Layout

```
TheBrain/
├── apps/
│   ├── admin/     Next.js 16 — operations & "ask" surface
│   ├── mobile/    Expo 56 (expo-router) — the capture surface
│   └── api/       Express 5 — modular monolith (auth + memory + health)
├── packages/
│   ├── types/             @thebrain/types  — zod contracts shared across every surface
│   ├── core/              @thebrain/core   — heat fn, tier buckets, retrieval scoring
│   ├── typescript-config/  shared tsconfig bases
│   └── eslint-config/      shared flat ESLint configs
└── architecture/   design docs (the master spec + 13 deep dives)
```

All TypeScript. Cross-platform shapes (the memory object, the four verbs, auth DTOs, the
heat model) live once in `@thebrain/types` and are consumed by the API and both clients —
one source of truth, validated at the edge with zod and inferred everywhere else.

## Backend — modular monolith

`apps/api` is a single deployable composed of self-contained modules under `src/modules/*`.
Each module exposes an `AppModule` (`{ name, basePath, router }`) and owns its routes →
controller → service → repository. Adding a feature means writing a module and registering
it in `src/app.ts`; nothing else changes. Each module is independently extractable into its
own service later (the path to the cognition/edge split in the spec).

Included modules:

- **auth** — register / login / refresh / me, JWT access+refresh, bcrypt hashing, `requireAuth`
  & `requireRole` guards reused by other modules.
- **memory** — the four verbs (`capture`, list/`remember`, `ask`), owner-scoped, heat-aware.
- **health** — liveness.

## Prerequisites

- Node ≥ 22
- pnpm 10 (`corepack enable`)

## Getting started

```bash
pnpm install

# copy env templates
cp apps/api/.env.example apps/api/.env
cp apps/admin/.env.example apps/admin/.env.local
cp apps/mobile/.env.example apps/mobile/.env

# run everything (turbo runs each app's dev task)
pnpm dev
```

Per-app:

```bash
pnpm --filter @thebrain/api dev      # http://localhost:4000/api
pnpm --filter @thebrain/admin dev    # http://localhost:3000
pnpm --filter @thebrain/mobile dev   # Expo dev server
```

## Running with Docker

A single command brings up the whole local stack in containers: the backing services
(Postgres + pgvector, Redis, NATS JetStream) plus the app images.

> **Storage is text-only for now (#46).** Voice capture still records and transcribes
> audio, but the audio blob is never persisted — it's read by speech-to-text, written
> as the transcript `text`, then discarded. There is no object-storage service.

```bash
cp .env.example .env   # connection strings + placeholder secrets for the stack
```

**Services only** — run the backing services in containers and the apps from source
(fastest inner loop, hot reload):

```bash
pnpm infra:up   # postgres, redis, nats (detached, each with a healthcheck)
pnpm dev        # api + admin from source, pointed at the containers via apps/api/.env

pnpm infra:logs # tail service logs
pnpm infra:down # stop & remove the service containers
```

**Full stack** — build and run the app images too (reproducible, what CI/prod resemble):

```bash
pnpm stack:up   # backing services + api & admin images (built, detached)
```

`api` and `admin` are built from their own multi-stage Dockerfiles (`turbo prune --docker`
for a lean per-app context) and wait for the backing services to report healthy via
`depends_on: condition: service_healthy`. The app services live under the compose `apps`
profile, so `pnpm infra:up` brings up services only while `pnpm stack:up` adds the apps.

| Endpoint | URL |
| --- | --- |
| API | http://localhost:4000/api/health |
| Admin | http://localhost:3000 |
| NATS monitoring | http://localhost:8222 |

> **Mobile (Expo) is intentionally excluded** from the containerised stack — it runs via
> Expo tooling (`pnpm --filter @thebrain/mobile dev`) on the host, not as a server
> container.

## Privacy & secrets

### Encryption at rest
- **Managed Postgres (Neon):** AES-256 encryption at rest is on by default — no action needed.
- **Local dev (Docker):** data is stored unencrypted on the host volume. This is acceptable for development; never run local dev with real personal data.
- **Audio (voice capture):** text-only storage for now (#46) — uploaded audio is transcribed then discarded, never persisted. The `rawRef` column is reserved (always null) for when object storage returns.

### Secrets management
Never commit a real secret. `.env` is gitignored. `.env.example` holds only placeholder values — copy it and fill in real secrets locally:

```bash
cp apps/api/.env.example apps/api/.env
# Generate real JWT secrets:
openssl rand -hex 32   # paste into JWT_ACCESS_SECRET
openssl rand -hex 32   # paste into JWT_REFRESH_SECRET
```

In production, inject secrets via your secret manager (Doppler, AWS Secrets Manager, etc.) rather than `.env` files.

### Private memories (`isPrivate`)
A memory marked `isPrivate: true` is **never** sent to a third-party model (embedding API or LLM). In Phase 0 this means private memories are excluded from all LLM answer contexts. The Phase 2 roadmap adds on-device embedding so private memories can be recalled without any network call.

## Workspace tasks

| Command | What it does |
| --- | --- |
| `pnpm build` | Build every package & app (Turbo, dependency-ordered) |
| `pnpm dev` | Run all dev servers |
| `pnpm lint` | ESLint across the workspace |
| `pnpm type-check` | `tsc --noEmit` across the workspace |
| `pnpm format` | Prettier write |

Shared packages (`types`, `core`) compile to `dist/` and are built before the apps via
Turbo's `^build` dependency.
