# Durable PostgreSQL coordinator for the OpenAI Agents SDK integration — scoping study

Status: **study only. No production code, nothing implemented, nothing proposed for merge.** It starts from the experimental architecture B of PR #41 (`examples/openai-agents`, not modified here) and from what the
journal work of the last weeks established (explicit `READ COMMITTED`, connection loss, idempotent `record()` with an explicit `eventId`, the connection budget of the tests). It ends with a plan in small PRs and the decisions
that only the owner can take.

## 1. What #41 gives, and what a durable coordinator must add

| area | #41 (in-memory, experimental) | a durable coordinator needs |
|---|---|---|
| approvals | `ApprovalStore` interface with compare-and-set transitions (`PENDING → DECIDING → APPROVED/REJECTED/VOID`), claim tokens, `completeStuckDecision` as an *operator* action | the same state machine in PostgreSQL: each transition one conditional `UPDATE … WHERE status = ANY($from) [AND claim_token = $t]` returning the row count; survives restart; visible to several processes |
| reviewer identity | `SimulatedTokenAuthenticator` (token → principal map); then `authorizeReviewer` (host rule: the grantor) | a verified credential (signature, issuer, audience, expiry, replay protection), bound to the approval being decided; authorization decided by the host AND re-checked by Authority (the approver must be the grantor — Authority authenticates nobody) |
| decisions | recorded in Authority (`approve`/`deny` through `record()`), outcome checked (`outcomes[].accepted`); an unknown outcome leaves the approval `DECIDING` | a **transactional outbox**: the decision and its intent are committed in the coordinator's database first; a worker applies it to Authority with a **deterministic `eventId`**, so a retry cannot add a second event (I8) |
| runs and snapshots | `RunState.toString()` kept as a string in memory; re-read and re-checked against the server's record at resume | the snapshot stored encrypted and integrity-protected, bound to run / tenant / user / schema version; verified **before** `RunState.fromString` (which does not authenticate) |
| resume after a crash | `RESUMING` runs and `DECIDING` approvals are listed for an operator, never released automatically | leases with fencing tokens and an explicit recovery policy: what can be retried automatically and what must go to a human |
| uncertain effects | `guard()` reports `UNKNOWN_OUTCOME` / `EFFECT_FAILED`; "retry after a consumed action says already processed"; no exactly-once | an **effect ledger** (intent → started → known result | unknown) and a reconciliation step that asks the *target* by idempotency key; never re-executes while unknown |

What stays true by design (and must be preserved): **enforcement is `authority.guard()` inside the tool's `execute`**; the SDK's pause and approval are a user-experience mechanism, never an authorization; `alwaysApprove` is never passed; the reviewer sends only an approval id, a decision and a credential; no exactly-once claim.

## 2. Target architecture

```
 reviewer UI ──credential, approval_id, decision──▶ ApprovalService ──┐
                                                                      │ one transaction (READ COMMITTED, explicit)
 agent run ──interruption──▶ Coordinator ── snapshot (AEAD) ──────────┤──▶ coordinator tables (PostgreSQL)
                                                                      │     approvals · decisions · runs · snapshots · outbox · effects
                      outbox worker (lease, SKIP LOCKED) ◀────────────┘
                                │ record(approvalGranted, eventId = f(decision_id))
                                ▼
                         Authority journal (PostgreSQL) ──▶ guard() ──▶ target (idempotency key = ticket / action)
```

**Topology choice (owner decision D-1).** (a) *Same database, separate schema, outbox* — recommended: the coordinator's tables and the Authority journal share an instance (one backup, one failover) but never one transaction, so no change to the SDK contract is
needed; atomicity across the two comes from the outbox plus the idempotent `eventId`. (b) *Same transaction* (decision row and approval event committed together): the only way to remove the outbox, but it needs a new "record inside the caller's transaction" API in the SDK — a public-contract change — and it couples the lock domains.
(c) *Separate databases*: needs the outbox anyway, adds a second failure domain.

## 3. The five requirements

### 3.1 Persistent human approvals
* Tables: `approval_request(approval_id, run_id, call_id, action_id, call_json, summary, args_hash, status, decided_by, intent, claim_token, claim_mark, created_at, expires_at)`, `run(run_id, status, resume_token, lease_owner, lease_until, epoch)`, `run_snapshot(run_id, ciphertext, key_id, aad_hash, created_at)`.
* Every transition is a conditional `UPDATE`; the in-memory CAS of #41 maps one-to-one, which makes #41's **test suite a conformance suite**: the same scenarios run against the in-memory store and the PostgreSQL store, results compared (differential, as done for B1/D1).
* **Expiry**: an approval that nobody decides expires (`VOID`, reason `EXPIRED`); a decision after expiry is refused. Policy value = owner decision D-2.
* **Per action vs per interruption** (#41's documented gap): Authority approves per action; the coordinator decides per interruption. A durable design should enforce one open interruption per action (unique partial index) so two reviewers cannot decide the same action differently.

### 3.2 Real authentication of approvers
* A `ReviewerAuthenticator` implementation based on a standard token (OIDC ID token / signed JWT): verify signature against the issuer's keys (cached, rotated), `iss`, `aud` (this coordinator), `exp`/`nbf` with a small leeway, `jti` replay cache in PostgreSQL, **nonce bound to `approval_id` and to the hash of the displayed arguments** so a token minted for one approval cannot decide another. Sensitive classes may require step-up (recent authentication, `acr`/`amr`).
* The principal comes from the verified token, **never from the request body**; the mapping token-subject → Authority principal id is explicit and audited.
* Two layers stay: the host's `authorizeReviewer` (is this person allowed to decide this approval?) and Authority's own rule (the approver is the grantor of the action's delegation, I14).
* Not solved by the coordinator: the reviewer UI can mislead (displayed arguments are untrusted content, as the README of #41 states).

### 3.3 Outbox and idempotent decisions
* `decision(decision_id, approval_id, reviewer, intent, created_at)` with `UNIQUE (approval_id)` — one decision per approval — and `outbox(decision_id, state PENDING|APPLYING|APPLIED|FAILED, attempts, lease…)` inserted **in the same transaction**.
* The worker claims rows with `SELECT … FOR UPDATE SKIP LOCKED`, calls `authority.record([...], eventId = "decision." + decision_id)`. Measured earlier in this project: with an explicit `eventId`, a second `record()` is accepted as a duplicate and inserts nothing; without one it creates a second event — so **the deterministic `eventId` is mandatory**, not optional.
* An unknown outcome (`UNAVAILABLE`, connection lost, **COMMIT acknowledgement lost** — measured: the write may well have been committed) leaves the row `APPLYING`; the retry is the same call with the same `eventId`, hence harmless. This replaces #41's "stuck `DECIDING` needs an operator" for the common case; what remains operator-only is a decision whose Authority outcome stays refused repeatedly (`FAILED`).
* Authority's answers drive the state: `outcomes[].accepted === false` is a refusal (the approver is not the grantor, the approval request is missing…) → `VOID`/`FAILED` with the reason; it is never retried blindly.

### 3.4 Safe resume after a crash
* A run is `WAITING → RESUMING → FINISHED|FAILED` with a **lease** (`lease_owner`, `lease_until`) and a monotone **epoch** (fencing token) incremented at each claim; every write of the resumer carries its epoch (`WHERE epoch = $e`), so a slow process that lost its lease cannot finish the run (#41 does this with a resume token; the epoch makes it survive a restart).
* **Recovery rules** (to be specified and tested like the crash matrix of D1): a run stuck in `RESUMING` whose lease expired is recovered only if the effect ledger says no effect was started (`INTENT` absent) → `WAITING` again; if an effect is `STARTED` or `UNKNOWN` → reconciliation first (3.6), never a blind re-run.
* Explicit isolation (`READ COMMITTED`), `lock_timeout` / `statement_timeout` on the coordinator's role, a pool sized for the workers, and the connection-loss guard are **prerequisites** taken from #47/#49, not redesigned.
* Crash points to inject (statement-level, before and after each, plus COMMIT acknowledgement lost): claim, outbox insert, Authority write, state update, snapshot write, resume claim, `guard()`, effect, ledger update.

### 3.5 Protected snapshots
* Envelope encryption (AES-256-GCM, per-snapshot data key wrapped by a KMS key — owner decision D-3), **associated data = (tenant, user, run_id, approval ids, schema version, args hashes)**: a snapshot copied to another run or user fails authentication. Integrity verified before parsing; size limits; schema-version check; TTL and deletion after the run finishes.
* The approval record keeps `snapshot_hash`; at resume the coordinator re-derives the interruptions from the snapshot and compares them with the server's record (as #41 does), now with a verified snapshot.
* Key rotation and re-wrapping are part of the design; a lost key makes pending approvals unrecoverable (fail closed: everything asks a human again).
* Relation to the V2 design (`V2_AUTHENTICATED_PREFIX_DESIGN.md`): independent. If V2 is adopted later, the approval events recorded by the outbox are simply journal events and inherit its seals.

### 3.6 Reconciliation of uncertain external effects
* **Effect ledger** `effect_attempt(action_id, ticket_id, idempotency_key, state INTENT|STARTED|RESULT_OK|RESULT_FAILED|UNKNOWN, detail, updated_at)`: `INTENT` is written **before** `guard()` runs the tool, `STARTED` when the target call is issued, the result afterwards. `guard()` already tells `EXECUTED` / `EFFECT_FAILED` / `UNKNOWN_OUTCOME`; the ledger makes that survive a crash.
* `EffectReconciler` interface, implemented **per target**: `lookup(idempotencyKey) → PERFORMED | NOT_PERFORMED | UNKNOWN`. A reconciler is the only authority on what happened outside; Authority bounds the *authorization* (one ticket, one redemption), not the effect.
* Policy: while `UNKNOWN`, nothing re-executes and the model is told "outcome unknown" (never "not placed"); after a deadline the case escalates to a human queue; a human resolution is itself a recorded decision. A target without a lookup keeps `UNKNOWN` forever — documented, not hidden.
* **No exactly-once claim**, anywhere (restating #41): the design reaches "at most one authorized attempt, and a recorded, reconcilable outcome".

## 4. Invariants and tests (to be written before the code)
* Authority I1–I32 unchanged; the coordinator adds: one decision per approval; one open interruption per action; no state change without its claim/epoch; an applied decision has exactly one journal event (deterministic `eventId`); a snapshot is used only if authenticated; an effect is never started without a ledger `INTENT`; an unknown effect is never re-executed.
* Test layers: (1) conformance suite shared with the in-memory store (#41's scenarios B1–B10 as the oracle); (2) crash matrix at every statement with recovery by retry, *before and after*, incl. acknowledgement lost; (3) concurrent coordinators (two processes, leases, fencing) — run in the PostgreSQL job within the connection budget (pools ≤ 4, peak gated); (4) differential in-memory vs PostgreSQL; (5) targeted mutants (outbox without `eventId`, CAS without claim token, snapshot not verified, ledger skipped…); (6) token tests (wrong audience, expired, replayed `jti`, token for another approval); (7) property tests on the state machine.

## 5. Implementation plan (each step a small Draft PR; nothing starts without the owner's go)
| step | content | exit criteria |
|---|---|---|
| C0 | specification: schema DDL (additive, separate schema), the interfaces (`ApprovalStore`, `Outbox`, `SnapshotVault`, `EffectLedger`, `EffectReconciler`, `ReviewerAuthenticator`), invariants, threat table | independent review of the spec; no code |
| C1 | PostgreSQL `ApprovalStore` implementing #41's interface; #41's tests become a conformance suite run on both | conformance green on PostgreSQL 16; crash matrix; mutants |
| C2 | `ReviewerAuthenticator` for a standard token + replay cache + binding nonce | token tests; no principal from the request body |
| C3 | outbox + worker + deterministic `eventId` | crash matrix incl. acknowledgement lost; duplicate-free journal |
| C4 | `SnapshotVault` (AEAD, AAD binding, rotation) | tamper / swap tests; key-loss behaviour documented |
| C5 | leases, epochs, recovery rules for runs and decisions | two-process tests; fencing tests |
| C6 | effect ledger + `EffectReconciler` interface + one reference reconciler (the example supplier) | "unknown is never re-executed" tests |
| C7 | end-to-end scripted demo on PostgreSQL, pinned output, operations notes, independent review | CI green incl. connection gate; review verdict |

## 6. Risks and what this does not solve
* The Agents SDK is pre-1.0 (`@openai/agents` pinned at 0.22.0 in #41); `RunState` format changes can strand stored snapshots (schema-version field, migration or fail-closed re-ask).
* An approval is per action in Authority; a human can still approve something that later turns out wrong — the design bounds and records it, it does not judge it.
* Reviewer UI deception, a compromised IdP, a compromised KMS, a malicious target that lies in `lookup`: outside the guarantees.
* Operational load: stuck decisions and runs must be monitored; the connection and lock settings of #47/#49 apply.
* Any change to the SDK's public contract (e.g. "record in the caller's transaction", option (b)) needs the owner's explicit approval.

## 7. Decisions needed from the owner
* **D-1** topology: same database + outbox (recommended), same transaction (needs an SDK change), or separate databases.
* **D-2** approval policy: expiry, four-eyes / quorum for which actions, step-up authentication.
* **D-3** the identity provider and token format; where the KMS key lives and who can use it.
* **D-4** which real target the first reconciler is written for (the example supplier is only a stand-in) and who handles the human queue.
* **D-5** where the code lives (a package next to the SDK, or inside `examples/openai-agents` until reviewed) and whether #41 is merged first, kept as the oracle, or superseded.
