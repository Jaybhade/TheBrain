# ADR-0004: Notification policy — triage, budget, quiet-hours, feedback

**Date:** 2026-06-30
**Status:** Accepted
**Deciders:** Founder (Jayesh), via the fix-issue design pass on #77

---

## Context

Phase 0 ships "one dumb reminder rule": `reminder-arm.ts` flips a future-time
intention to `prospective`, and `notifications/reminders-queue.ts` arms a pg-boss
**delayed** job that, on fire, creates a Notification row and pushes to every
registered device — fire-once, no triage/budget/quiet-hours (the file itself
notes that is Phase 1 / #18).

§07 specifies the real policy: four trigger sources → a triage scorer → a gate
that **pushes, batches into a digest, or stays silent**, with anti-spam as the
load-bearing P0 ("one useless ping → permanent mute"). This is epic **#18**.
This ADR records the design and resolves #77's open questions so the
implementation tickets can be filed (gated on the Phase 0 exit, #73).

## Decision

**We will build a unified delivery pipeline fronted by a triage scorer and an
anti-spam gate**, on top of the existing pg-boss delayed-job mechanism — no new
infrastructure.

- **Triage scorer:** `score = urgency(fire_at, lead) × (salience ×
  feedback_multiplier)`; context match `×1.25`. Class thresholds
  **≥0.85 INTERRUPT · ≥0.55 TIMELY · ≥0.25 DIGEST · else SILENT**.
- **Quiet hours / circadian:** default `22:00–08:00` local (IANA tz from device);
  non-INTERRUPT held and re-evaluated at window end.
- **Token-bucket backpressure:** refill ~4/hr, capacity 6; INTERRUPT exempt;
  overflow → digest queue, coalesced into one morning-slot (08:30 local) ping.
- **Deadline-decay ramp:** lead times `[7d, 1d, 3h, 30m]`, urgency `0 → 1`, with a
  `completed` signal that cancels remaining timers.
- **Feedback loop:** outcome → salience delta (engaged +0.15 … dismissed −0.18);
  topic multiplier clamped 0.4–1.6; **3 dismissals → propose mute**.
- **Idempotent delivery key:** `notify:{object_id}:{lead_index}` so retries/
  multi-lead timers never double-send.

## Resolved open questions

### 1 · Multi-lead durable timers — **pg-boss now (multiple delayed jobs), not Temporal**

Arm one pg-boss delayed job per lead in the `[7d, 1d, 3h, 30m]` ramp; the
idempotent delivery key dedupes, and a `completed` signal cancels the rest. This
reuses the mechanism `reminders-queue.ts` already proves. **Revisit → Temporal**
at the §02.5 **P08** trigger (workflows that are long-lived, multi-step, and need
first-class cancellation/visibility beyond what delayed jobs give).

### 2 · Where the dismissal / engagement signal originates — **mobile push action (primary) + admin feed (secondary)**

The feedback loop needs an outcome signal. Primary source: a **mobile push
action** (engaged/dismissed on the notification); secondary: a dismiss/engage
control in the admin feed. This needs a small **client surface** — filed as part
of the feedback-loop ticket, with the server-side salience-delta logic
independently testable via a fake signal.

### 3 · Insight-sourced nudges — **defer**

One of §07's four trigger sources is insight-mined nudges, which depend on nightly
consolidation (§08 **J6**, epic #81). **Defer that source**; build the policy
around the other three triggers (prospective fires, deadline ramps, context
matches) now, and wire insight nudges when consolidation lands.

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| Temporal for multi-lead timers now | First-class durable workflows | Premature (§02.5 P08 not yet hit); pg-boss delayed jobs + idempotent key suffice at this scale |
| No token bucket, rely on triage thresholds alone | Simpler | Thresholds gate *quality*, not *volume*; a burst of high-salience items still spams. Anti-spam is the P0 — needs a rate limiter |
| Keep fire-once reminders (status quo) | Zero work | Never becomes "proactive but not annoying" — the Phase 1 exit criterion (dismissal < 20%) |
| Server-only feedback (no client signal) | No client work | Without an engaged/dismissed signal the feedback multiplier can't learn — a client surface is required |

## Consequences

**Positive:**
- Anti-spam becomes structural (triage gate + token bucket + digest coalescing),
  directly targeting the dismissal-rate exit criterion.
- Reuses pg-boss — no new infra; the idempotent key makes multi-lead timers safe.
- The feedback loop closes onto §06 salience, so the system learns what to
  surface.

**Negative / Trade-offs:**
- Triage multiplies by a **real** salience — so the value of this work depends on
  the encoder (#74) writing real salience (today it's a constant 0.6). The triage
  ticket is blocked on the encoder accordingly.
- A client push-action surface is new work (mobile + admin).
- Per-user timezone is needed for quiet hours (a `users.tz` field, shared with the
  consolidation design).

**Neutral / Worth noting:**
- Implementation is **gated on the Phase 0 exit-gate (#73)** per §13; the filed
  tickets carry #73 as a blocker.
- Test targets noted (not asserted here): ~0% pushes in quiet hours; ≥70% of a
  burst collapsed into one digest.

## Revisit Trigger

- Adopt **Temporal** when multi-lead/cancellable workflows outgrow pg-boss delayed
  jobs (§02.5 P08).
- Re-tune triage thresholds / token-bucket rates against the real dismissal-rate
  metric once there is usage data.
- Wire the **insight-nudge** trigger source when consolidation J6 (#81) lands.
