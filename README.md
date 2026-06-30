# TheBrain — MNEMO

A personal **memory operating system**: capture a thought, file it by heat, surface it at
the right moment. This is the Turborepo monorepo that implements the architecture in
[`architecture/`](architecture/).

> Four verbs — **capture · remember · inform · ask** — over one memory substrate.
> Every memory carries a recomputed **heat** score that decides its storage tier and recall rank.

## Phase 0 status

The single gate that decides when Phase 0 is **done** — and therefore when we start
*implementing* Phase 1 ("make it a brain"). Per §13.2, the gate is not a dashboard metric;
it is _"do you reach for it without being told to."_ When all five are met, [#73](https://github.com/Jaybhade/TheBrain/issues/73)
is closed — and that close is the signal to begin Phase 1.

_Tracking since 2026-06-29._

| ✓ | Exit criterion (§13.2) | Status / date |
| --- | --- | --- |
| ☐ | Founder uses it **daily, unprompted, for 14 consecutive days**. | not yet |
| ☐ | **capture → recallable in < 10s** (spoken thought findable before you put the phone down). | not yet |
| ☐ | At least one reminder fires **reliably and on time, end-to-end, for a week with zero misses**. | not yet |
| ☐ | **ACK latency p95 < 400ms** — capture never feels like it's "thinking". | measuring |
| ☐ | Asked it something you'd **forgotten** and it answered correctly **at least once**. | not yet |

**ACK p95 is measured, not asserted.** Each `POST /capture` records its ACK latency into a
bounded in-memory reservoir (`apps/api/src/modules/memory/ack-latency.ts`); the rolling
summary is exposed at `GET /admin/stats` → `captureAckLatency.p95` (also `count`, `p50`,
`max`). Mark the criterion met once p95 settles below 400ms over real daily use.

**Deliberately faked in Phase 0** (these are Phase 1/2, _not_ gate requirements): no
tiering · no triage (one dumb reminder rule) · no graph · no consolidation · no
multi-agent · no encryption tier.

**Running notes** — update as evidence lands:
- Daily-use streak: _0 days (start tracking on first unprompted daily use)._
- First correct "forgotten" recall: _not yet — record the date + what it surfaced._

## Architecture

Two clients talk to one Express **modular monolith**. Writes are acknowledged fast and the
heavy work (embed + classify) is handed to a **durable pg-boss queue** backed by Postgres,
so a capture never blocks on a model call. All AI dependencies sit behind **provider
interfaces** that fall back to deterministic fakes when no key is set — dev, CI, and tests
run fully offline.

```mermaid
graph TB
    subgraph clients["Clients"]
        mobile["📱 Mobile · Expo 56<br/>voice-first capture"]
        admin["🖥️ Admin · Next.js 16<br/>ask · browse · ops dashboards"]
    end

    subgraph api["apps/api — Express 5 modular monolith"]
        direction TB
        auth["auth<br/><i>JWT access+refresh · bcrypt</i>"]
        memory["memory<br/><i>capture · remember · ask</i>"]
        notif["notifications<br/><i>reminders · push tokens</i>"]
        adminmod["admin<br/><i>service status · metrics</i>"]
        health["health<br/><i>liveness</i>"]
    end

    subgraph shared["Shared packages"]
        types["@thebrain/types<br/><i>zod contracts</i>"]
        core["@thebrain/core<br/><i>heat · tiers · scoring</i>"]
    end

    subgraph data["Stateful infra"]
        pg[("Postgres<br/>+ pgvector<br/><i>HNSW cosine</i>")]
        queue{{"pg-boss queues<br/><i>encode · reminders</i>"}}
    end

    subgraph providers["Provider interfaces — real-when-keyed, else fake"]
        embed["Embedding<br/><i>Voyage · OpenAI · Fake</i>"]
        llm["LLM<br/><i>Claude · OpenAI · Fake</i>"]
        stt["Transcriber<br/><i>Groq · Fake</i>"]
        push["Push<br/><i>Expo · Fake</i>"]
    end

    mobile -->|"REST /api · JWT"| api
    admin  -->|"REST /api · httpOnly cookie"| api

    memory --> pg
    auth --> pg
    notif --> pg
    memory -->|"enqueue encode"| queue
    notif  -->|"enqueue delayed reminder"| queue
    queue -.->|"worker drains"| memory
    queue -.->|"worker fires"| notif

    memory --> embed
    memory --> llm
    memory --> stt
    notif  --> push
    embed --> pg

    api -.->|"validate at edge"| types
    memory -.-> core
    clients -.-> types

    classDef store fill:#1f2933,stroke:#9aa5b1,color:#e4e7eb;
    classDef ext fill:#243b53,stroke:#829ab1,color:#e4e7eb;
    class pg,queue store;
    class embed,llm,stt,push ext;
```

### Capture → recall data flow

The write path returns immediately; encoding happens asynchronously so the memory becomes
searchable a moment later. The read path embeds the question, does a vector search, and
grounds the LLM answer only in the memories it retrieved.

```mermaid
sequenceDiagram
    autonumber
    participant U as 📱 User
    participant API as memory module
    participant Q as pg-boss (encode)
    participant E as Embedding / LLM
    participant DB as Postgres + pgvector

    Note over U,DB: capture (write — fast ack)
    U->>API: POST /capture (text, or voice→STT transcript)
    API->>DB: INSERT memory (status=active, embedding=null)
    API->>Q: enqueue encode(memoryId)
    API-->>U: 201 Created (id) — returns before encoding
    Q->>E: embed + classify transcript
    E-->>Q: vector(1024) + typeAttrs + heat
    Q->>DB: UPDATE memory SET embedding, heat, summary

    Note over U,DB: ask (read — grounded answer)
    U->>API: POST /ask (question)
    API->>E: embed(question)
    E-->>API: query vector
    API->>DB: vector search (cosine, heat-ranked, owner-scoped)
    DB-->>API: top-k memories above RECALL_MIN_SCORE
    API->>E: answer using only retrieved context
    E-->>API: grounded answer (or "I don't know")
    API-->>U: answer + citations
```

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
cp apps/mobile/.env.example apps/mobile/.env.local

# run everything (turbo runs each app's dev task)
pnpm dev
```

Per-app:

```bash
pnpm --filter @thebrain/api dev      # http://localhost:4000/api
pnpm --filter @thebrain/admin dev    # http://localhost:3000
pnpm --filter @thebrain/mobile dev   # Expo dev server
```

**Mobile API URL.** The Expo app reads its API base URL from `EXPO_PUBLIC_API_URL`
(Expo's public-env convention), falling back to `http://localhost:4000/api` when
unset — so it works out of the box for local dev. To point a device/simulator at
a different API (your machine's LAN IP, or a deployed URL), set it in the
gitignored `apps/mobile/.env.local` rather than editing source:

```bash
# apps/mobile/.env.local
EXPO_PUBLIC_API_URL=http://192.168.1.50:4000/api   # e.g. your LAN IP for a physical device
```

**Dev seed (optional).** With a database up and migrated, load a demo user plus
~30 realistic memories (every type and tier) so the memory browser has something
to show:

```bash
pnpm --filter @thebrain/api seed     # login: demo@thebrain.dev / demo
```

The seed is dev-only — it's idempotent (re-running rebuilds the same corpus) and
refuses to run when `NODE_ENV=production`.

## Running with Docker

A single command brings up the whole local stack in containers: the backing service
(Postgres + pgvector) plus the app images. The job queue runs on Postgres via **pg-boss**,
so no separate broker is required — the `redis` and `nats` compose entries are reserved for
future use and currently report `unconfigured`.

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
