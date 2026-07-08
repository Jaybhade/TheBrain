# ADR-0010: The vault — per-user envelope encryption, crypto-shred deletion, and an on-device path for vault-tier memories

**Date:** 2026-07-08
**Status:** Proposed
**Deciders:** Architecture (design pass for epic #21, issue #256) — awaiting founder acceptance
**Implements:** deep-dive §12.2 (privacy & security), §13.7 R1 (trust is the gate into onboarding strangers)
**Extends:** ADR-0003 (privacy foundations — isolation invariant, soft-delete, `isPrivate` fence)

---

## Threat model (§12.2, stated first)

The vault design is answerable only against the specific adversaries §12.2 names. We
design against all five; each decision below cites which one it counters.

1. **Stolen disk / DB dump / backup exfiltration.** An attacker gets a raw Postgres
   snapshot, an object-store bucket, or a nightly backup. §12.2: "a raw database or
   object-store dump is useless without per-user KMS calls — a stolen disk yields
   nothing." Mitigation must make ciphertext-at-rest self-contained: keys never live
   in the same blast radius as the data.
2. **Single-key compromise.** One key leaks. §12.2 fixes the blast radius at **exactly
   one user** via per-user DEKs — never a single global key that decrypts everyone.
3. **Third-party model exfiltration.** A frontier provider (OpenAI/Voyage/Anthropic)
   receives, retains, or trains on a memory it should never have seen. ADR-0003's fence
   (`isPrivate && isThirdParty`, live in `encode-queue.ts`) counters this today for
   `isPrivate`; the vault tier hardens it from "don't send plaintext" to "the plaintext
   is never decryptable off-box at all."
4. **Regulatory erasure that soft-delete cannot satisfy.** GDPR Art. 17 / DPDP §12 grant
   a genuine right to erasure, which collides with Plane 11's "never hard-delete"
   (ADR-0003 tombstone + audited purge, #111). §12.2 reconciles them with crypto-shred:
   destroy the DEK, and every replica and backup becomes permanently unreadable in one
   operation — without scrubbing every copy.
5. **Insider / operator access.** An operator with DB and application access (the
   audited cross-user browser, #253/#280) can read any row. The vault must remain opaque
   to an operator who does not hold the user's re-auth factor.

**Non-adversary (explicitly out of scope):** an attacker who has compromised the live
application process *while a user is actively transacting* and can read an unwrapped DEK
held in request memory. Envelope encryption bounds the *window* (one request) and the
*blast radius* (one user), but does not defend a fully-owned live process. §12.2 accepts
this; so do we.

---

## Context

§12.2 makes privacy "the architecture's first constraint, designed in from the schema
up," and §13.7 R1 makes the vault **the gate into onboarding strangers** — Phase 2 is
not "done" until "a sensitive memory can be marked private and is provably never sent to
a third-party model (vault + on-device path)." The asymmetry §12.2 names is total: the
upside of intimacy is a moat, the downside of one breach is extinction.

Today, after ADR-0003 (#110/#111/#112), the privacy floor is:

- **Isolation** is structural — every repository read takes `userId` first (§2.1).
- **Delete** is a reversible tombstone; only the audited purge job (`purge-queue.ts`,
  #111) hard-deletes, after a retention window.
- **`isPrivate`** fences third-party providers at the encode choke points
  (`embedForEncode` / `summarizeForEncode` / `extractForEncode` / `classifyForEncode` /
  `extractTypeAttrsForEncode` in `apps/api/src/modules/memory/encode-queue.ts`, each
  guarded by `memory.isPrivate && provider.isThirdParty`). A private memory is therefore
  **not vector-embedded** (no local embedder is wired), and stays recallable only via
  in-Postgres FTS/keyword/temporal doorways (ADR-0006).

What the floor does **not** do — and what §12.2 requires before strangers arrive:

- Data is **plaintext at rest**. ADR-0003 was explicit that "full envelope encryption /
  vault tier / crypto-shred remain Phase 2 (epic #21)." A stolen disk today yields
  everything (threat 1).
- Delete is soft-then-purge, but **purge scrubs rows**; there is no crypto-shred, so a
  compliance erasure must chase every replica and backup (threat 4).
- `isPrivate` is a **single flag** with one behaviour (fence third parties). It is not a
  tier — no re-auth, no separate key, no encryption, no exclusion from nudges/summaries
  (threats 2, 5).

The prior read/write-path ADRs (0005–0009) all took the same shape: **build the behaviour
on what we already run, ship it self-hostable-first, and name the trigger that graduates
to the heavy dependency.** ADR-0009 in particular chose "adopt the pattern now, defer the
framework (Temporal/LangGraph) to a named trigger." This ADR applies that discipline to
encryption: adopt envelope encryption + a vault tier now, on a **file-based local KMS**
and a **repository-seam decrypt boundary**, and defer cloud KMS + a local inference stack
to named triggers — because §12.2's own build note (§13.7) is "self-hosted, one trusted
user first; the on-device path is the gate into Phase 2, not day-one."

---

## Decision

**We will introduce a `vault` memory tier protected by per-user envelope encryption — a
per-user Data Encryption Key (DEK) wrapped by a KMS-held Key Encryption Key (KEK),
ciphertext at rest for vault rows' content and derived artifacts, decryption at the
repository seam behind a per-recall re-auth gate — with real deletion implemented as
crypto-shred (DEK destruction) layered on top of ADR-0003's tombstone/purge, self-hosted
first (file-based local KMS + an in-Postgres-only recall path), graduating to a cloud KMS
and a local inference stack on named triggers.**

The five questions #256 poses, resolved:

### Q1 · Envelope scheme — file-based local KMS, decrypt at the repository seam, only ciphertext + a minimal blind index at rest

- **Which KMS (self-hosted-first).** The `KeyManager` is an **interface** with two
  implementations behind the fake-by-default seam (invariant §2.5):
  - **`LocalKeyManager` (default, self-hosted):** the KEK is a root key held in a
    **file/OS keyring outside the database** (an [`age`](https://github.com/FiloSottile/age)-style
    X25519 identity, or libsodium sealed boxes — a small, audited, dependency-light
    primitive, *not* hand-rolled crypto). Wrapped DEKs (`encrypt(KEK, DEK)`) are stored
    per-user alongside the user record. This satisfies threat 1 (the KEK is not in the DB
    blast radius) on a single box with no cloud account.
  - **`CloudKeyManager` (graduation):** AWS KMS / GCP KMS / Vault Transit — the KEK
    lives in an HSM and is never exported; the app calls `unwrap(wrappedDek)` per request.
    This is the §12.2 "app has *use*, not *possession*" ideal, deferred to the trigger
    below because it demands a cloud dependency the self-hosted founder phase must not
    require.
  - **Fake `KeyManager`** (tests): deterministic, in-memory, no real crypto — forced in
    `vitest.config.ts` so tests never touch a keyring or the network.
- **Where decryption happens — the repository seam, not column-level.** Vault content is
  stored as ciphertext in the existing `memories` table (a `vault_ciphertext bytea` +
  `dek_id` + `nonce`, `content` NULL for vault rows). The **repository** (`memory.repository.ts`,
  the only DB access, §2.1) is the choke point: it unwraps the user's DEK via the
  `KeyManager`, decrypts on read, encrypts on write, and returns the same `@thebrain/types`
  shape callers already expect. Rationale: the repository is *already* the single
  `userId`-scoped seam (ADR-0003, §2.1); making it the crypto seam means every existing
  caller is transparently protected and no new code path can read a vault row without
  going through decrypt. Column-level (pgcrypto) encryption was rejected — see Alternatives.
- **What stays queryable, and what that leaks.** This is the hard part. A fully-encrypted
  row cannot be vector-searched or FTS-matched by Postgres. Consistent with ADR-0003's
  stance for `isPrivate` ("no vector recall until a local embedder lands"):
  - **Vault rows are excluded from the third-party embedder entirely** (the fence already
    forbids it; encryption makes it structural).
  - **No plaintext FTS/trigram index** over vault content — the ADR-0006 keyword doorway
    is disabled for vault rows, because a Postgres FTS `tsvector` is effectively a
    plaintext bag-of-words and would defeat encryption-at-rest (threat 1 leak). Vault rows
    are recallable by **metadata that is intentionally left cleartext** (owner, timestamps,
    coarse type, user-applied tags) via the temporal/graph doorways, plus — once the local
    stack lands (Q4) — **locally-computed embeddings stored as ciphertext and decrypted
    into the ANN candidate set per request**.
  - **What the cleartext metadata leaks (stated honestly):** existence, count, capture
    time, coarse type, and any tags the user themselves attached remain visible to threat
    1/5. We accept this: §12.2's guarantee is about *content* ("read my therapy notes"),
    and leaving a queryable spine of non-content metadata is the price of any recall at
    all. A "metadata-blind" vault (encrypt timestamps/tags too) is named as a future
    option in the Revisit trigger, not built now.

### Q2 · Crypto-shred vs. purge — DEK destruction is DEK-scoped (per-DEK), composed with ADR-0003, not replacing it

Crypto-shred **layers on top of** ADR-0003, it does not replace the tombstone/purge model:

- **Everyday delete stays soft** (tombstone + `deleted_at`), fully reversible — §12.2's
  "internal operations are always soft." The DEK is untouched; the ciphertext is
  recoverable. This is undo/trash.
- **Real (compliance) delete = crypto-shred:** destroy the relevant DEK. Every vault
  ciphertext encrypted under it becomes permanently unreadable across all replicas and
  backups **in one operation**, without scrubbing every copy (§12.2, threat 4). The
  audited purge job (#111) still runs to reclaim rows on its retention schedule, but
  correctness of erasure no longer *depends* on the purge reaching every backup — the key
  is gone.
- **Granularity — DEK-scoped, and we provision two DEKs per user, not one.** Per-*memory*
  keys were considered and rejected (Alternatives): a DEK per memory means N key-wrap
  records and N KMS unwrap calls per multi-row recall — the §12.1 cost model (cost ∝
  active attention) inverts. Instead, per §12.2's "**separate DEK from the user's general
  corpus; can be shredded independently**," each user has:
  1. a **general DEK** (wraps the general corpus, once we encrypt it — see Migration), and
  2. a **vault DEK** (wraps vault-tier content), shreddable **independently** of the
     general corpus.
  "Erase my vault" shreds the vault DEK only; "erase my account" shreds both. Per-memory
  granular erasure is delivered by the **existing tombstone+purge** path (row-level),
  which is sufficient for "I didn't mean to save that" — crypto-shred is the *account/tier*
  guarantee, purge is the *row* guarantee, and they compose.
- **Audit.** DEK destruction is an audited event (the append-only audit trail, #255/#282)
  and emits a signed certificate of deletion (§12.2 compliance table). The audit records
  *that* a key was destroyed and *when*, never key material.

### Q3 · Vault tier semantics — a strict superset of `isPrivate`: fence + encryption + per-recall re-auth + nudge/summary exclusion

`isPrivate` (ADR-0003) is **one flag with one behaviour** (fence third parties). `vault`
is a **strictly stronger tier** that implies everything `isPrivate` does and adds three
things (§12.2 "the vault tier"):

| Property | `isPrivate` (today) | `vault` (this ADR) |
|---|---|---|
| Fenced from third-party providers | yes | yes (inherited) |
| Encrypted at rest (own DEK) | no | **yes** |
| Per-recall re-authentication (biometric/passphrase) before surfacing | no | **yes** |
| Excluded from proactive nudges (§07) & cross-memory summaries unless explicitly invoked | no | **yes** |
| Independently crypto-shreddable | no | **yes** (vault DEK) |

Modeled as a **`sensitivity` enum on the memory** — `normal | private | vault` — in
`@thebrain/types` (superseding the boolean `isPrivate` at the type level; see Migration).
Ordering is a lattice: `vault ⊃ private ⊃ normal`. Every guard that today checks
`isPrivate` (the encode fence; the recall `publicHits` filter) is rewritten to check
`sensitivity >= private`, so the vault automatically inherits the fence with zero new
fence sites — directly honouring invariant §2.2 ("any new code path that sends memory
content off-box must add the same check") by *not adding a new path*. The re-auth gate is
a **recall-time** guard in the read path (ADR-0007 state machine): a vault hit is withheld
from the candidate set unless the request carries a fresh re-auth token, and it is dropped
silently from proactive/consolidation contexts (never surfaced unbidden).

### Q4 · On-device / self-hosted inference — embedding first (MVP local stack), summarize next, answer-synthesis stays cloud-with-fence

Given the fake-by-default seams (LLM, embeddings, rerank), we grade the encode/recall
stages by how much a *local* model costs us in capability:

- **Embedding — YES, first (the minimum viable local stack).** A local embedding model
  (e.g. a small sentence-transformer / GTE / bge model producing **`vector(1024)`** to
  match the load-bearing schema dim, §1) wired as a **non-third-party** `EmbeddingProvider`
  (`isThirdParty = false`) is the smallest stack that unlocks vault semantic recall. Its
  output is encrypted under the vault DEK at rest and decrypted into the ANN candidate set
  per request. This is *the* thing ADR-0003 named as its revisit trigger ("the moment a
  local embedding model is wired, private memories should embed locally") — this ADR is
  that moment for the vault tier.
- **Summarize / entity-extract — YES, second, on a small local instruct model.** Quality
  drops vs. the frontier `strong` model, but the encode path is already hardwired to
  `fast` (§2.4), so a small local model is an acceptable `fast`-class substitute for vault
  rows. Capability lost: worse summaries/entities for vault content specifically — an
  accepted, honest degradation.
- **Answer synthesis (the `ask` `strong`-model step) — NO, stays cloud, protected by the
  fence + ZRA, and vault content simply does not enter its context.** A local model good
  enough for grounded multi-hop synthesis is beyond the self-hosted-first budget. The
  consequence: **a vault memory cannot be used as grounding in a synthesized answer** in
  Phase 2 — it is recallable (surfaced, cited, re-auth-gated) but not *summarized-with* by
  the frontier model. Capability lost, stated plainly: "ask a question that reasons across
  your vault" is not supported until a local `strong`-class model graduates (Revisit). This
  is the §12.2 boundary — vault content "never leaves the trust boundary; processed only by
  self-hosted open models."

**Minimum viable local stack = one local embedding model** (non-third-party provider,
1024-dim), everything else stays fenced/cloud. That is the smallest cut that makes the
§13.7 R1 gate ("provably never sent to a third-party model") true for the vault tier.

### Q5 · Migration — existing `isPrivate` rows are grandfathered as `private`, not silently promoted to `vault`

- Existing `isPrivate = true` rows **map to `sensitivity = 'private'`**, not `'vault'`.
  They keep exactly today's behaviour (third-party fence, no vector recall, plaintext at
  rest). We do **not** silently promote them: `vault` implies encryption + re-auth, and
  retroactively locking a user's existing private memories behind a re-auth gate they
  never set up would be a surprising, potentially lock-out-inducing change.
- **`vault` is opt-in going forward.** A user (or a future migration they trigger) can
  promote `private → vault`; promotion is the point at which the row is (re-)encoded under
  the vault DEK and re-embedded locally. `isPrivate = false` rows stay `normal`.
- The **general-corpus encryption** (encrypting *all* rows under the general DEK, threat 1
  for non-vault data) is scoped as a **later ticket, gated behind the KeyManager landing**,
  and is explicitly *not* required for the vault tier to ship — the vault is the trust gate
  (§13.7 R1); general-corpus-at-rest encryption is defence-in-depth that can follow. The
  boolean `isPrivate` is kept as a **derived accessor** (`sensitivity !== 'normal'`) for one
  release so admin/mobile aren't broken in the same PR, then removed (a follow-up ticket).

---

## Alternatives Considered

| Option | Why considered | Why rejected |
|---|---|---|
| **Cloud KMS (AWS/GCP KMS, Vault Transit) as the default now** | It is the §12.2 ideal — KEK in an HSM the app never possesses; rotation & audit for free | §13.7 is explicit that Phase 2 is *self-hosted, one trusted user first*; a hard cloud-KMS dependency makes the founder phase un-runnable offline and couples the trust gate to a cloud account. We keep it behind the same `KeyManager` interface and graduate to it on the multi-user/hosted trigger — the seam makes the swap a one-boundary change, exactly like ADR-0009's framework graduation. |
| **Column-level encryption (pgcrypto `pgp_sym_encrypt` in SQL)** | Keeps crypto "in the database," minimal app change | Puts the DEK **into SQL statements and the query log** (threat 1 & 5 leak), can't integrate a file/OS-keyring or cloud KMS KEK, and scatters crypto across every query instead of the one repository seam ADR-0003 already established. The repository seam gives us one auditable choke point and keeps keys out of the DB entirely. |
| **Per-memory DEK (a key per memory row)** | Maximum granularity — shred exactly one memory by destroying its key | N wrapped-key records + N KMS unwraps per multi-row recall inverts the §12.1 cost model (cost ∝ active attention, not stored count) and balloons KMS call volume. Per-*row* erasure is already delivered by ADR-0003's tombstone+purge; crypto-shred's job is the *tier/account* guarantee, where two DEKs per user (general + vault) is the right granularity per §12.2. |
| **Plaintext FTS index over vault content (for keyword recall parity)** | Vault rows would keep the ADR-0006 keyword doorway | A Postgres `tsvector` is a plaintext bag-of-words sitting in the same DB as the ciphertext — it defeats encryption-at-rest against a disk dump (threat 1). We accept losing keyword recall for vault rows in exchange for real at-rest secrecy; local embeddings (Q4) restore *semantic* recall without a plaintext index. |
| **Defer the whole vault to a later phase; ship general-corpus encryption only** | Simpler; one uniform encryption story | §13.7 R1 makes the vault + on-device path *the* gate into onboarding strangers — it is the Phase 2 exit criterion, not optional. Deferring it defers Phase 2's whole point. General-corpus encryption is the part we defer (behind the same KeyManager), not the vault. |
| **Local `strong` model for vault answer synthesis now** | Would make "reason across your vault" work fully on-box | A local model good enough for grounded multi-hop synthesis is well beyond the self-hosted-first hardware/effort budget; forcing it now would either blow the budget or ship bad answers. We ship local *embedding* (the MVP unlock) and keep synthesis cloud+fenced, naming the local-strong-model graduation trigger. |

## Consequences

**Positive:**
- A stolen disk / DB dump / backup yields **no vault content** (threat 1) — the §12.2
  "raw dump is useless" guarantee becomes real, with the KEK outside the DB blast radius.
- Single-key compromise is bounded to **one user, one tier** (threats 2, 5) — per-user
  DEKs, plus an independently-shreddable vault DEK.
- Real erasure is **one operation** (destroy the DEK) that covers every replica and backup
  (threat 4), reconciling GDPR/DPDP with Plane 11's "never hard-delete" — and it composes
  with, rather than replaces, ADR-0003's tombstone/purge and the #255 audit trail.
- The fence hardens **structurally**: `vault ⊃ private` means every existing `isPrivate`
  guard covers vault with **zero new fence sites** (honours §2.2 by not adding a path).
- The crypto seam is the **repository** — the one place already scoped by `userId` (§2.1)
  — so every existing caller is transparently protected and the graduation to cloud KMS is
  a change at one boundary (the `KeyManager`), not a rewrite.
- Makes the **§13.7 R1 gate** ("a sensitive memory is provably never sent to a third-party
  model — vault + on-device path") achievable, with a spy-provider test as the proof.

**Negative / Trade-offs:**
- **Vault rows lose keyword (FTS) recall** and lose *all* semantic recall until the local
  embedder lands — a real capability cut for the most sensitive memories, accepted because
  privacy never trades down for recall (ADR-0003's principle, extended).
- **Vault content cannot ground a synthesized `ask` answer** in Phase 2 (answer synthesis
  stays cloud+fenced) — "reason across your vault" is unsupported until a local strong
  model graduates. A genuine product gap we are choosing to defer.
- **Cleartext metadata still leaks** existence/count/time/coarse-type/user-tags to threats
  1 & 5 — a metadata-blind vault is future work, not this ADR.
- **New operational surface:** a KeyManager, a root key to back up and rotate (lose the
  local KEK file and every wrapped DEK is dead — a self-inflicted crypto-shred), a re-auth
  factor to enroll and recover, and encrypt/decrypt on the hot repository path (latency +
  the DEK-unwrap cache to reason about).
- **`isPrivate` → `sensitivity` is a shared-types change** (`@thebrain/types`) that
  propagates to api/admin/mobile (§4) — a coordinated migration, softened by a one-release
  derived accessor.

**Neutral / Worth noting:**
- This ADR **extends** ADR-0003 (does not supersede it): isolation, soft-delete, and the
  fence all stand; the vault is the "Phase 2 vault" ADR-0003 explicitly deferred, now
  specified. ADR-0003's revisit trigger ("revisit the no-vector-recall stance the moment a
  local embedder is wired") is **fired by this ADR** (Q4).
- Single-box, self-hosted, one-trusted-user first (§13.7) — cloud KMS and a richer local
  inference stack are deferred to the triggers below, following ADR-0009's
  emulate-then-graduate discipline.
- The `sensitivity` enum leaves room for future tiers without another boolean.

## Revisit Trigger

Reopen this decision when **any** of:

1. **The deployment goes multi-user / hosted (leaves the single trusted box)** → graduate
   `LocalKeyManager` → **`CloudKeyManager`** (AWS/GCP KMS / Vault Transit) so the KEK lives
   in an HSM the app never possesses, with managed rotation — the §12.2 ideal. The
   `KeyManager` interface makes this a one-boundary swap.
2. **A local `strong`-class model becomes affordable to self-host** → revisit Q4's "answer
   synthesis stays cloud" so vault content can ground synthesized answers fully on-box,
   closing the deferred product gap.
3. **A user or regulator requires metadata-blind vaulting** (existence/timing itself is
   sensitive) → revisit Q1's "cleartext metadata spine," accepting the recall cost of
   encrypting timestamps/tags/type.
4. **A real data-retention / statutory erasure window is defined** → pin the crypto-shred +
   certificate-of-deletion SLA and the general-corpus-encryption rollout to it (this also
   revisits ADR-0003's purge-retention trigger).
