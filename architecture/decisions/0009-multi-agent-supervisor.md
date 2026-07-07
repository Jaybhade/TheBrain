# ADR-0009: Multi-agent supervisor + roster — adopt the pattern, defer the frameworks

**Date:** 2026-07-07
**Status:** Accepted
**Deciders:** Architecture (design pass for epic #17, issue #205)
**Implements:** deep-dive §03 (system topology), §09 (multi-agent), §13.5 (complexity follows need)

---

## Context

§09 specifies MNEMO's cognition as **eight bounded agents** (Encoder, Linker,
Scheduler, Triage, Recall, Consolidator, Metacognition, Supervisor) coordinated by
**two orchestrators**: Temporal for *execution across time* (schedules, retries,
durable resume) and LangGraph for *reasoning in the moment* (a stateful graph that
routes a request between agent nodes). Every model call goes through one router
that resolves a **class** (`fast` / `strong`), never a vendor.

That is the **target** topology. But the *components* §09 describes already exist
in the codebase as plain code paths — they were built incrementally by ADR-0001…
0008:

- **Model router** (ADR-0002, #105/#108): the `fast`/`strong` chokepoint, with
  per-user budgets + cost telemetry, is **done**. Encode→`fast`, recall→`strong`
  is already wired. This is §09.8's LiteLLM router, in TypeScript.
- **Recall** (ADR-0007): plan → budgeted multi-doorway fan-out → fuse → rerank →
  reconstruct → confidence, wired into `ask()`. The state machine's `runPlan`
  **already enforces a per-request budget and degrades** a doorway that overruns —
  this is exactly §09.5's "budget is a first-class citizen, routing is pure state
  predicates, the model runs inside nodes."
- **Consolidator** (ADR-0008): the nightly jobs (J1–J6) run on a **per-user,
  idempotent, resumable pg-boss workflow** with a `consolidation_progress` cursor —
  §09's "Temporal owns the nightly window, resumes mid-flight," emulated on pg-boss.
- **Encoder / Scheduler / Triage / Linker** exist as the encode pipeline, the
  reminders queue, the notification triage scorer, and the entity-graph sync.

So Phase 1's gap is **not** the agents. It is (a) an explicit **supervisor** layer
that decides which agent runs with what budget, and (b) **typed I/O contracts**
between agents so coordination is schema-checked rather than convention. The
question §13.5 forces — *"complexity follows need; build this when one agent can't
do the job"* — is whether we adopt Temporal + LangGraph **now** to get (a) and (b),
or whether we adopt the **pattern** now and the **frameworks** later.

Every prior read/write-path ADR (0005–0008) took the same shape: **emulate the
durable/stateful behaviour on what we already run (pg-boss, in-process TS), ship
the behaviour, and name the trigger that graduates to the heavy framework.** This
ADR applies that discipline to orchestration itself.

## Decision

**We will implement the §09 supervisor *pattern* — a fixed, typed agent roster
with per-agent model class + budget + failure policy, coordinated by a plain
in-process TypeScript supervisor over the seams we already run (the model router,
the recall state machine's budgeted fan-out, and the pg-boss workflows) — and
DEFER Temporal and LangGraph until a named trigger proves the in-process
emulation insufficient.**

Concretely, resolving §09's five open questions:

### Q1 · Supervisor technology — plain TS orchestrator, not Temporal + LangGraph (yet)

A **TypeScript supervisor** owns routing: a deterministic function over a typed
job state that decides the next agent and debits a per-request budget
(`{ hopsLeft, tokensLeft, msLeft }`), exactly as `runPlan` already debits a
doorway budget. **Routing is pure state predicates, never an LLM call** (§09.5) —
so the trace is explainable and the router is unit-testable without a model.

- **Time / durability stays on pg-boss** (schedules, retries+backoff, the nightly
  window, resume-via-progress-cursor). No Temporal.
- **In-moment reasoning stays as direct TS composition** (the recall state machine
  is the `ask` subgraph; the consolidation harness is the `nightly` subgraph). No
  LangGraph.

**Named graduation triggers** (see Revisit): adopt **Temporal** when the API runs
multi-instance *or* the 14-night-unattended consolidation streak (§13.2) needs
cross-crash durability beyond pg-boss's at-least-once + cursor; adopt **LangGraph**
when a job needs **cyclic, checkpoint-resumable reasoning with a human-in-the-loop
pause** — i.e. the Metacognition `ask_user` clarify-and-resume loop (§09.6). Until
one fires, neither framework earns its operational + polyglot cost.

### Q2 · Roster + I/O contracts — the §09.3 eight, typed in `@thebrain/types`, wired to what exists

The roster is **fixed at eight** (§09.3) — a new capability first tries to fit an
existing contract; a new agent is the last resort. Each agent gets a **typed
input/output contract** (zod schemas in `@thebrain/types`, an `AgentContract`
shape carrying `name`, `plane`, `modelClass`, `tokenBudget`, `inputSchema`,
`outputSchema`, `onFailure`) so the supervisor validates every hand-off.

Phase-1 wiring maps contracts onto **code that already exists**; two are deferred:

| Agent | Plane | Phase-1 status |
|---|---|---|
| Encoder | P00·03 | **exists** — encode pipeline; wrap in the typed contract |
| Linker | P04 | **exists** — entity-graph sync; wrap |
| Scheduler | P05 | **exists** — reminders/prospective queue; wrap |
| Triage | P06 | **exists** — notification triage scorer; wrap |
| Recall | P07 | **exists** — read-path state machine; wrap |
| Consolidator | P08 | **exists** — nightly J1–J6; wrap |
| **Supervisor** | P10 | **new (this ADR's tickets)** — the thin TS router |
| **Metacognition** | P10 | **deferred** — read path returns honest low-confidence misses without it; it lands with the `ask_user` loop (a LangGraph graduation trigger) |

### Q3 · Model-class budget per agent — declared in the contract, enforced by the supervisor

Every agent's contract carries its **model class** (`fast` | `strong`) and a rough
token budget; the §09.8 table is the source of truth (Encoder/Linker/Scheduler/
Triage = `fast`; Recall/Consolidator/Metacognition/Supervisor = `strong`). This
finishes what #105/#108 started (encode→fast, recall→strong already wired) by
making the class **total across the roster** and moving it into the contract
rather than being implicit at the call site. The supervisor enforces the
**per-request** budget (hops/tokens/ms); the router enforces the **per-class** cost
cap (ADR-0002). No agent names a vendor.

### Q4 · Failure semantics — per-agent policy, retries in the durable layer

Each contract declares one failure policy, taken verbatim from §09.4 and mapped
onto primitives we already have:

- **Encoder → never drop:** emit a single low-confidence raw object (the #101
  attention-gate behaviour).
- **Recall → degrade:** drop the slow doorway and proceed (`runPlan` already does
  this — "degrade, don't time out").
- **Consolidator → resume:** pg-boss retry + `consolidation_progress` cursor;
  deltas roll to the next night, corpus never corrupts.
- **Triage → fail-quiet:** default to `digest`, never escalate to interrupt on
  uncertainty.
- **Scheduler → flag:** register no timer, flag the object for the morning digest.
- **Supervisor → best-effort:** on budget exhaustion return `{ partial: true }`,
  never loop (the budget guard runs first on every hop).

**Retries live in the durable layer (pg-boss today, Temporal later), never in
agent code** — an agent throwing is a signal, not something it retries itself.

### Q5 · Phase-1 non-goals — named so scope holds

Phase 1 explicitly does **not** build: Temporal; LangGraph; a Python (FastAPI)
cognition service; the Metacognition agent + `ask_user` pause/resume; open-ended /
cyclic agent loops (the supervisor is a bounded DAG, not a while-loop); dynamic
agent spawning; cross-user agents; or tool-using agents beyond the fixed doorway
tool set Recall already has. The roster does not grow past eight in Phase 1.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| **Temporal + LangGraph now** (epic #17's original framing) | It is the §09 target; durability + checkpoint-resume come for free; matches the spec literally | §13.5 gates complexity on need, and nothing in Phase 1 needs it: routing is deterministic (§09.5 says pure predicates, no LLM), the nightly window already resumes on pg-boss, and the app is single-instance. It adds a second runtime (and likely a Python service) to buy behaviour we already emulate — the exact over-build ADR-0005…0008 avoided. |
| **LangGraph only** (keep pg-boss for time, add the graph for reasoning) | The reasoning layer is where a graph seems to earn its keep | The one path that needs a *graph* (cyclic reason→ask-user→resume) is Metacognition, which is deferred. The `ask` and `capture` paths are acyclic and already expressed as budgeted TS composition; a graph framework there is ceremony with no branch it can't already take. |
| **No supervisor — keep ad-hoc wiring** | It works today; each entry point calls its pipeline directly | Loses the two things the ticket exists to add: a single place that owns budget/routing, and *typed* hand-offs. Prompt drift and cost leaks become unauditable — precisely §09.3's "fog of micro-agents" failure, inverted. |
| **Python cognition service now** (polyglot, per epic #17's note) | LangGraph/LiteLLM are Python-native; the ecosystem is richer | Introduces a network hop, a second deploy target, and a serialization seam for zero Phase-1 benefit — our router + state machine are already TypeScript and tested. Revisit only if/when we adopt LangGraph. |

## Consequences

**Positive:**
- Auditable **typed contracts** between agents (schema-checked hand-offs), and one
  router — the two things §09.3 says separate an architecture from a swarm.
- **Zero new infrastructure.** Reuses the model router, the recall state machine's
  budget/degrade, and the pg-boss resumable workflows — all shipped and tested.
- Routing is **pure predicates** → the supervisor is unit-testable with no model,
  and every routing decision appears verbatim in the trace (§09.5).
- The graduation path is **additive at the seam**: because agents are already
  typed contracts invoked behind a budget, wrapping them in a Temporal activity /
  LangGraph node later is a change at *one* boundary, not a rewrite of the agents.

**Negative / Trade-offs:**
- **No cross-restart durability beyond pg-boss's** at-least-once + progress cursor.
  A mid-request crash on the `ask` path re-runs the request rather than resuming
  mid-graph. Accepted: `ask` is short and idempotent; only the nightly path needs
  resume, and it has one (the cursor).
- **No human-in-the-loop pause/resume** — the Metacognition `ask_user` clarify loop
  is deferred, so a low-confidence recall returns an honest miss instead of asking
  a clarifying question. This is a real product gap we are choosing to defer.
- The TS supervisor is an **emulation we intend to graduate**: when a trigger
  fires, the router/orchestration layer is *replaced* by Temporal+LangGraph, not
  extended. We accept re-doing the orchestration seam once, in exchange for not
  carrying two runtimes through Phase 1.

**Neutral / Worth noting:**
- Single-language (Node/TS) for now; epic #17's polyglot (Python) question is
  **deferred to the LangGraph graduation trigger**, not answered here.
- This ADR **reframes epic #17** from "introduce Temporal + LangGraph" to "adopt
  the supervisor pattern; graduate the frameworks on trigger." The epic body is
  updated to link here.

## Revisit Trigger

Reopen this decision — and with it the polyglot (Python) question — when **any** of:

1. **The API runs multi-instance** (horizontal scale), so schedules/timers and the
   working-set cache can no longer live in one process → adopt **Temporal** for
   durable, instance-independent scheduling.
2. **The §13.2 "14 nights unattended, zero data-loss" consolidation criterion**
   cannot be met on pg-boss's guarantees (observed dropped/duplicated nightly runs
   that the progress cursor doesn't cover) → adopt **Temporal** workflows.
3. **A job needs cyclic, checkpoint-resumable reasoning with a human-in-the-loop
   pause** — i.e. we build **Metacognition + `ask_user`** (§09.6) → adopt
   **LangGraph** for that subgraph, keeping the deterministic router for the rest.

Until a trigger fires, the plain TS supervisor over pg-boss + the existing seams is
the decision.
