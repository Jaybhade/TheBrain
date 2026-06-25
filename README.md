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
