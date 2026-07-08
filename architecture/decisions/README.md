# Architecture Decision Records

One file per decision, numbered sequentially. An ADR records **what** was decided,
**why**, what was rejected, and the **named trigger** that would reopen it. The design
authority above these is the master spec in [`../mnemo-deep-dive/`](../mnemo-deep-dive/)
(§01–§13); each ADR maps a slice of that spec onto the code and files the
implementation tickets.

Statuses: **Accepted** (decision stands) · **Superseded** (points at its replacement).
"Implementation" below is the delivery state of the tickets each ADR filed, as of
2026-07-02 — the decision itself stays Accepted regardless.

| ADR                                       | Decision                                                                                       | Design issue                                          | Implementation                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](0001-encoder-pipeline.md)          | Encoder pipeline — staged enrichment into a structured memory_object                           | [#74](https://github.com/Jaybhade/TheBrain/issues/74) | **Partial.** Summary + content-hash re-embed (#97), entities/tags (#98), real salience/confidence (#99), attention gate (#101) shipped. Open: 5-type classifier (#96), typeAttrs (#100), multi-object split (#102), encoder_version backfill (#103).             |
| [0002](0002-model-router.md)              | Model router — one TS chokepoint over the provider seam (fast/strong classes, budgets, cost)   | [#75](https://github.com/Jaybhade/TheBrain/issues/75) | **Done.** Router core (#105), per-user/route budget caps (#106), cost telemetry (#107), encoder→fast / recall→strong wiring (#108).                                                                                                                              |
| [0003](0003-privacy-foundations.md)       | Privacy foundations — isolation invariant, soft-delete, isPrivate hardening                    | [#76](https://github.com/Jaybhade/TheBrain/issues/76) | **Done.** Tombstone + audited purge (#111), type-enforced `userId` scoping on every read (#110), encoder privacy fence (#112).                                                                                                                                   |
| [0004](0004-notification-policy.md)       | Notification policy — triage, budget, quiet-hours, feedback                                    | [#77](https://github.com/Jaybhade/TheBrain/issues/77) | **Partial.** Unified delivery + idempotent key (#114), quiet-hours (#116), token-bucket backpressure (#117), morning digest (#118) shipped. Open: triage scorer (#115), deadline-decay ramp (#119), dismissal feedback loop (#120).                              |
| [0005](0005-heat-tiering-engine.md)       | Per-type heat + continuous tiering engine (hysteresis, dwell, forgetting GC)                   | [#78](https://github.com/Jaybhade/TheBrain/issues/78) | **Done.** Per-type half-lives (#130), on-access re-warm (#131), scheduled recompute + re-tier (#132), hysteresis/dwell (#133), TTL-accelerated forgetting GC (#134).                                                                                             |
| [0006](0006-hybrid-retrieval-doorways.md) | Hybrid retrieval doorways in Postgres — FTS+trigram, temporal B-tree, recursive-CTE graph walk | [#79](https://github.com/Jaybhade/TheBrain/issues/79) | **Done.** Keyword (#136), temporal (#137), graph (#138) retrievers shipped as owner-scoped repository methods.                                                                                                                                                   |
| [0007](0007-read-path-state-machine.md)   | Recall as a read-path state machine — plan → fuse → rerank → reconstruct → confidence → spread | [#80](https://github.com/Jaybhade/TheBrain/issues/80) | **In progress.** Query planner (#140) shipped. Open: RRF fusion (#141), rerank (#142), grounded reconstruction (#143), citation verifier (#144), confidence bands (#145), spreading activation (#146), recall-is-rewrite (#147), held-out eval (#148).           |
| [0008](0008-nightly-consolidation.md)     | Nightly consolidation — per-user, idempotent, resumable pg-boss workflow                       | [#81](https://github.com/Jaybhade/TheBrain/issues/81) | **Ticketed, not started.** Harness (#197) → J1 (#198) → J2 (#199) · J3 (#200) · J5 (#201) · J6 (#202) · reversal (#203) under epic [#15](https://github.com/Jaybhade/TheBrain/issues/15); blocked on encoder classifier (#96) landing real types to consolidate. |
| [0009](0009-multi-agent-supervisor.md)    | Multi-agent supervisor + roster — adopt the pattern (typed roster, budgeted TS router), defer Temporal + LangGraph to a named trigger | [#205](https://github.com/Jaybhade/TheBrain/issues/205) | **Proposed — tickets pending.** Reframes epic [#17](https://github.com/Jaybhade/TheBrain/issues/17): a plain TS supervisor over the model router + recall state machine + pg-boss workflows; frameworks graduate on multi-instance / durable-nightly / human-in-the-loop triggers. Implementation batch awaiting approval. |
| [0010](0010-vault-envelope-encryption.md) | The vault — per-user envelope encryption (DEK/KEK), crypto-shred deletion, on-device path for a `vault` tier; self-hosted-first, extends ADR-0003 | [#256](https://github.com/Jaybhade/TheBrain/issues/256) | **Accepted — tickets pending.** Epic [#21](https://github.com/Jaybhade/TheBrain/issues/21), §12.2 / §13.7 R1: file-based local KMS + decrypt at the repository seam, `sensitivity` enum (`vault ⊃ private ⊃ normal`), crypto-shred layered on the #111 tombstone/purge, local embedder as the MVP on-device stack. Cloud KMS + local synthesis graduate on named triggers. Implementation batch awaiting approval. |

## Numbering note

ADRs 0005–0008 were renumbered on 2026-07-02: parallel design passes had filed two
ADRs as `0003` and two as `0004`. The sequence now follows the design-issue order
(#74–#81). If an external link points at the old `0003-heat-tiering-engine.md`,
`0004-hybrid-retrieval-doorways.md`, `0005-read-path-state-machine.md`, or
`0006-nightly-consolidation.md`, the content now lives at 0005 / 0006 / 0007 / 0008
respectively.

## Writing a new ADR

Use the `/adr` skill. Take the next free number (`ls | sort | tail`), keep the
what/why/alternatives/consequences/revisit-trigger shape, and add a row to the table
above.
