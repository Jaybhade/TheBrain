# ADR-0002: Model router — a thin TS class chokepoint over the provider seam

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #75

---

## Context

Every model call should pass through **one chokepoint** that picks a model
*class* (`fast` vs `strong`), enforces per-user/per-route budget caps, logs cost,
and lets us hot-swap a model via config (§09.8, §12.3). Today there is no such
chokepoint:

- `apps/api/src/modules/memory/llm/index.ts` (`getLlmProvider`) selects **one**
  provider from env — `claude-haiku-4-5`, `gpt-4o-mini`, or the deterministic
  fake — built once and cached. There is no notion of a *class*, no cost
  accounting, and no budget ceiling. Parallel seams exist for embedding and
  transcription.
- Callers (recall in `memory.service.ts`, the future encoder in #74) get whatever
  the single env knob selected — there is no way for the encoder to demand
  *cheap* while recall demands *strong*.

§12's "cardinal sin" is running a strong model on the **ingest** path (the
encoder runs on every capture; a strong model there is a 10× cost blowout).
§10.7 explicitly calls the chokepoint "costly to retrofit" and says to adopt it
early — even though the multi-agent roster itself (§09) is deferred.

This ADR records the router design and resolves #75's open questions so the
implementation tickets can be filed (gated on the Phase 0 exit, #73).

## Decision

**We will build a thin TypeScript router in front of the existing LLM provider
seam.** Callers request a **class** (`fast` | `strong`), never a vendor. Config
maps class → `{ model, fallback chain, max_budget }`. The router resolves the
class to a concrete provider (reusing the existing factory), computes and logs
per-call cost, and rejects calls that would breach a budget ceiling.

```
caller → router.complete({ class: 'fast' | 'strong', ... })
            │
            ├─ resolve class → { provider, model, fallback[] }   (config)
            ├─ check budget   → per-user + per-route ceiling      (reject if over)
            ├─ call provider  → existing llm seam (fake/claude/openai)
            └─ record cost    → structured log + admin stats
```

- **`fast`** → `gpt-4o-mini` / `claude-haiku` class, fallback to a cheaper/other
  vendor. The **encoder (#74) wires to `fast`**.
- **`strong`** → `sonnet` class, fallback `opus`/other. **Recall wires to `strong`.**
- With no API key, every class resolves to the **fake** provider, so dev/CI/tests
  stay offline (preserves the seam's current behaviour).

We do **not** adopt a multi-agent orchestrator or a Python gateway now — this is
a thin seam wrapper, the minimum that makes class + cost a first-class concern.

## Resolved open questions

### 1 · TS router vs an existing gateway (Portkey / OpenRouter / LiteLLM) — **thin TS router**

Build it in TS over the existing seam. The API is TypeScript end-to-end; an
external gateway (or Python LiteLLM) adds a network hop, a dependency, and a
second place to hold secrets, for routing logic that is ~100 lines here. §10.7's
guidance is to adopt the *chokepoint pattern* early, not a heavyweight product.
**Revisit** if/when cognition splits into a separate Python service, or routing/
budget needs outgrow a hand-rolled seam (multi-vendor failover SLAs, prompt
caching across providers) — then graduate to Portkey/OpenRouter.

### 2 · Where budgets live — **per-user durable column is source of truth; in-memory counter is the hot-path cache**

Hard ceilings must survive a restart, so the authoritative spend/cap lives in a
**per-user DB column** (e.g. `users.monthly_budget_usd`, `users.spend_usd`,
reset window). To avoid a DB write on every call, the router keeps an **in-memory
counter** per (user, route) that it flushes/reconciles periodically and on
threshold-cross. Per-route ceilings (e.g. "ingest ≤ X/day") can stay purely
in-memory at this phase — they are rate-shaping, not billing. **Revisit** the
reconciliation cadence if multi-instance deployment makes the in-memory counter
diverge (then move to a shared store, §05.9 Redis candidate).

### 3 · Cost telemetry now or later — **log per call + surface an aggregate in `/admin/stats` now**

Cost-per-call is computed at the chokepoint regardless (it's needed for budget
enforcement), so **log it now** as structured output and surface a rolling
aggregate at `GET /admin/stats` — reusing the bounded-reservoir pattern shipped
for `captureAckLatency` in #73 (`apps/api/src/modules/memory/ack-latency.ts`). A
full per-model / per-user cost dashboard is a **later** UX ticket, not a blocker.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Adopt the `litellm` library | Batteries-included routing/budgets | Python-side; our API is TS — adds a service + hop. Build a thin TS router; revisit if cognition moves to Python |
| Adopt a hosted gateway (Portkey/OpenRouter) | Managed failover, dashboards | Extra dependency + secret surface for ~100 lines of logic; premature at one user |
| Defer until the multi-agent roster (§09) | Less work now | §10.7: retrofitting cost control across N call sites later is the expensive path — adopt the chokepoint early |
| Per-call DB write for budgets | Always-accurate spend | A DB write on every model call is wasteful; in-memory counter + periodic reconcile is enough at this scale |

## Consequences

**Positive:**
- The encoder (#74) can demand `fast` and recall `strong` — the §12 cardinal-sin
  guard becomes enforceable (and testable: a unit test asserts the ingest path
  can only resolve `fast`).
- Cost becomes visible (logged + in `/admin/stats`) from the first real call.
- Models hot-swap via config without touching call sites; fake fallback keeps CI
  offline.

**Negative / Trade-offs:**
- A new indirection between callers and providers; every model call site migrates
  to request a class (one-time churn across recall + the encoder seam).
- A `users` budget column + reconciliation logic is new state to maintain.
- In-memory per-route counters are per-instance — correct only until we run
  multiple API instances (revisit trigger noted).

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13. The filed
  tickets carry #73 as a blocker so the backlog enforces it.
- The encoder design (#74/ADR-0001) already assumes this router exists; the
  encoder tickets soft-depend on the router landing.

## Revisit Trigger

- Move routing to Portkey/OpenRouter/LiteLLM if cognition splits to a Python
  service, or multi-vendor failover SLAs / cross-provider prompt caching are
  needed.
- Move budget counters to a shared store (Redis) when the API runs on more than
  one instance and per-instance counters diverge.
