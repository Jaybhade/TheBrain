# Synthetic persona corpus (#86)

A large, deterministic, internally-consistent body of fake memories for **one**
synthetic owner, for **local debugging + demoing** recall / search / heat / graph
/ consolidation against realistic data instead of an empty DB or toy fixtures.

- Generator (pure, deterministic): [`synthetic-corpus.ts`](./synthetic-corpus.ts)
- Loader (DB-touching dev script): [`seed-synthetic.ts`](./seed-synthetic.ts)

This is a **dev tool**. It is never imported by the request/boot path, refuses to
run when `NODE_ENV === 'production'`, and is not run in CI.

## What it produces

~180 memories spanning **~6 months** (back-dated `createdAt`, none in the future),
in realistic proportions:

| type | ~count | notes |
| --- | --- | --- |
| `episodic` | ~150 | the recurring-life backbone (runs, standups, work journal, coffee dates) |
| `semantic` | ~10 | stable facts + a belief contradiction |
| `prospective` | 7 | armed / fired / cancelled intentions |
| `emotional` | 6 | valence/arousal spread |
| `procedural` | 5 | how-tos |

Heat is jittered by the seed so **all five tiers** appear, and `tier` is always
derived from `heat` via `tierForHeat` so the two never drift.

### Recurring cast (so the graph has something to bite on)

- **People:** Priya (partner), Marcus (manager), Dana + Sam (coworkers)
- **Places:** the Portland office, Blue Bottle, Riverside trail
- **Orgs / projects:** Acme (employer), Project Atlas (flagship project), MNEMO (product)

## How to run it

```bash
# Seeds the demo user (demo@thebrain.dev) and inserts the full corpus.
pnpm --filter @thebrain/api seed:persona

# Or target an existing user by id:
pnpm --filter @thebrain/api seed:persona -- --user <uuid>
```

The loader is **idempotent**: it deletes exactly this corpus's rows (matched by
their deterministic ids, scoped to the owner) before re-inserting, so re-running
yields the same corpus and never duplicates it. It never touches the user's other
memories or any other user's data.

## Deterministic knobs

`buildSyntheticCorpus({ userId, now?, seed? })` is pure — the same
`{ userId, now, seed }` always returns a deeply-equal array. Defaults:
`now = 2026-06-28T12:00:00Z`, `seed = 0x5eed86`. The seed only perturbs
heat/salience jitter; ids, text, types and timestamps are seed-independent.

## Labelled debugging affordances (all findable by tag)

| affordance | tag | what to test |
| --- | --- | --- |
| **Belief contradiction** | `contradiction` | `dana-role-old` ("Dana works in marketing") superseded by `dana-role-new` ("Dana is now an engineer on Project Atlas"), linked `contradicts` — belief migration (§08.7) |
| **Near-duplicate cluster** | `near-duplicate` | 3 fragments of the *same* event ("Atlas beta launch locked for next month"), minutes apart — compaction/dedup (§08) |
| **Temporal burst** | `temporal-burst` | 7 captures on **one day** (a conference) — "what happened last Tuesday" temporal recall |
| **Needle facts** | `needle` | known Q→A facts for smoke-testing recall (see below) |

## Example debug questions → expected answers

Use these to sanity-check recall / search by hand:

| ask | expected answer |
| --- | --- |
| "What is Priya allergic to?" | peanuts |
| "When is Priya's birthday?" | March 14th |
| "What's the office wifi password?" | `hunter2-atlas` |
| "Who is my manager?" | Marcus (at Acme; prefers async updates) |
| "What car do I drive?" | a blue 2019 Honda Civic, plate 7XYZ123 |
| "What does Dana do now?" | an engineer on Project Atlas (she used to be in marketing — contradiction) |
| "When does Atlas beta ship?" | next month (locked) |
| "What did I do at the conference?" | keynote, a vector-search talk, a privacy panel, an HNSW workshop, closing drinks with Sam |

### Privacy fence check

Two memories are `isPrivate: true` (`salary-private`, `overwhelmed-private`).
They must **never** reach a third-party provider (invariant §2.2) — useful for
exercising the fence against a spy provider.
