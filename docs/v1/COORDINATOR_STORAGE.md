# Durable coordinator — PostgreSQL storage (first production PR, Draft)

Scope: **schema and storage only**, in an isolated module `src/coordinator/`. Nothing in the engine, the SDK, `SPEC.md` or the published package changes (the SDK package is built from
`src/sdk/index.ts` only; a test pins that nothing outside `src/coordinator` mentions the module). The OpenAI Agents SDK example of PR #41 stays an experimental reference.

## This is NOT a production approval system (read first)

* **Reviewer identities are host assertions.** `decisions.identity_assurance` is pinned by a `CHECK` to `'HOST_ASSERTED'`. Nothing authenticates a person: no OIDC, no signature, no replay
  protection of an approval. The database roles below separate **duties** (who may call which function); they do **not** identify **people**: **a holder of the reviewer role can assert any
  reviewer id**, so a single caller can reach a two-approver quorum alone (this is pinned by a test named `KNOWN LIMIT`). Until a later PR authenticates reviewers (OIDC) and checks that they
  are entitled to approve, **nothing here may be presented, or used, as an approval system for production**.
* **An outbox event is never a proof that Authority authorized anything.** See "What an outbox event is, and what a dispatcher must verify".
* No snapshot protection, no reconciliation of external effects, no delivery of the outbox. No exactly-once claim.

## Security model

One dedicated schema (`authority_coordinator` by default), **owned by a dedicated OWNER role** that is `NOLOGIN`, not superuser, and never used by the application (the installer refuses any other kind of
owner). The application connects with **five distinct roles**; none is the owner, none is `public`, none may be a superuser (the grants refuse it):

| Role family | Can EXECUTE | Can do directly on the tables |
|---|---|---|
| `requester` | `create_run`, `request_approval`, `abort_run` | SELECT |
| `reviewer`  | `record_decision` | SELECT |
| `worker`    | `claim_run`, `renew_claim`, `release_claim`, `complete_decision` | SELECT |
| `dispatcher`| `outbox_record_attempt`, `outbox_mark_dispatched` | SELECT |
| `reader`    | nothing | SELECT |

**No role has INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER on any table, no privilege on any sequence, no CREATE in the schema, and nothing stronger than an ACCESS SHARE lock.** Every mutation is a
`SECURITY DEFINER` function owned by the owner, with `search_path` pinned to the empty path (everything is schema-qualified), EXECUTE revoked from PUBLIC and granted to one family only. The functions:
validate identifiers strictly (never normalizing), lock the run row first (one lock order), **recompute the approval policy in the database**, check claims and fencing, **build the outbox payloads themselves**, and take every
timestamp and every sequence value from the server. The client supplies requests, never facts. `seq` columns are `GENERATED ALWAYS`; creation times are set by triggers; the outbox payload column is never an input.
Row triggers and CHECK constraints remain as a **second layer** against mistakes on the owner side; `auditCoordinatorSchema` re-derives all of the above from the catalog.

Installation (`installCoordinatorSchema`) runs with an administrative connection, creates the objects as the owner, stores the schema version and a **fingerprint of the exact DDL**, and **never trusts a pre-existing schema**:
an existing schema is audited (owner of every object, version, fingerprint, enabled triggers, SECURITY DEFINER and pinned `search_path` of the functions, no PUBLIC privilege, and optionally each role's privileges) and refused with the list of violations.
There is no migration framework: another version is refused, not "upgraded".

Server-side timeouts: the roles get defaults (`lock_timeout` 5 s, `statement_timeout` 15 s, `idle_in_transaction_session_timeout` 30 s) and the store sets them per call (a stalled lock wait becomes the retryable `LOCK_TIMEOUT`).
These GUCs are session-settable, so they bound a careless caller, **not a hostile role**: a holder of a role can still keep a run's row lock by sitting in an open transaction (see residual risks).

## State machine

```
PENDING ──requestApproval──► AWAITING_APPROVAL ──quorum──► APPROVED ──complete_decision (live claim, epoch, token)──► DECIDED  (+ outbox RUN_APPROVED_DECIDED)
   │ │                           │   ▲                         │ │
   │ │                           │   └── a revocation drops ───┘ │
   │ │                           │       below the quorum        │
   │ └── REJECT ──► REJECTED ◄───┴──────────── REJECT ───────────┘   (REJECTED is terminal; + outbox RUN_REJECTED, same transaction)
   └── abort / (any non-terminal) ──► ABORTED
```
Terminal: `REJECTED`, `DECIDED`, `ABORTED`. **A refusal on a `PENDING` run (approval not requested yet) rejects it atomically; REJECTED is terminal for that run, a new request needs a NEW run.**
Transitions are enforced in the function (read under `FOR UPDATE`, written conditionally on the version), by the `runs_guard` trigger (transition table, version +1, quorum, recorded refusal, live claim) and by CHECK constraints.

## Approval policy (`record_decision` in SQL is the authority; `policy.ts` is its reference model, compared by a differential test over 750 random steps)

* **Quorum.** Minimum per sensitivity held by the database (ORDINARY 1 by default or 2 via the installation option, SENSITIVE always 2); a request may ask for more, never less; fixed when approval is requested and immutable. Only the run's requester may request approval.
* **Distinct approvers.** A reviewer counts at most once; a second approval by the same reviewer is **recorded and not applied** (`ALREADY_APPROVED`). **The requester of a run cannot approve it** (`REQUESTER_CANNOT_APPROVE`, recorded, never counted) but may refuse it.
* **Bounds.** At most 32 reviewers hold an active approval (`APPROVER_LIMIT`, recorded); a run keeps at most 1000 decision rows for approvals/revocations, with 100 more reserved for refusals (`DECISION_LIMIT`, an explicit error, nothing recorded).
* **Refusal.** A REJECT is applied whenever the run is not yet decided — PENDING, AWAITING_APPROVAL or APPROVED, even after a full quorum — with its outbox event in the same transaction. A refusal that cannot be applied
  (run already DECIDED, REJECTED or ABORTED) is **recorded, returned with `lateRefusal: true`**, and after DECIDED it gets **its own durable event** `RUN_LATE_REFUSAL`. It never fails because of the number of earlier approvals:
  its payload contains no approver list (size-independent) and its slots are reserved. An approval after a refusal is recorded and not applied.
* **Revocation.** A reviewer withdraws only their own active approval; below the quorum the run returns to AWAITING_APPROVAL and a worker's completion and renewals then fail (`ILLEGAL_TRANSITION`: stop working).
* **Identifiers.** Run, decision and worker ids: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. Actor ids (requester, reviewer): lowercase ASCII `^[a-z0-9][a-z0-9._@:+-]{0,127}$`. Anything else is **refused, never rewritten**, so `Alice`, `alice `, homoglyphs, control characters and lone surrogates cannot become extra approvers.
  `canonicalActorId()` lets a host map its own spellings deliberately before calling.

## Claims and fencing

* A worker claims an `APPROVED` run: epoch 1, or the previous epoch + 1 after expiry or release. The holder is the pair **(workerId, secret claimToken)**; only a SHA-256 of the token is stored. Asking again with the same pair returns the same claim (a lost acknowledgement converges);
  **a second process that merely shares the workerId is refused everywhere (claim, renew, release, complete, and the replay of a completion)**. A live lease of another holder is `CLAIM_HELD`.
* Every sensitive write of a worker reads the claim in the same transaction (epoch, worker, token, live lease). A worker that paused past its lease and wakes up is fenced out. A renewal never shortens a lease, is refused after expiry or release (`CLAIM_EXPIRED`) and once the run can no longer be decided.
  Leases are bounded (10 ms to 15 min). The database repeats the key checks: a run cannot become `DECIDED` without a live, unreleased claim of the stated epoch, and a live claim cannot be taken over.
* **Fencing protects database writes only.** A worker that is paused after it started an external effect, and fenced out afterwards, may already have done it, and its heir may do it again. Preventing duplicate external effects needs the epoch to travel with the effect (a later PR).
* Time is the database's `clock_timestamp()`; no worker clock matters. A step of the database clock (NTP, failover, restore) can expire or extend leases.

## Outbox

`complete_decision` and the refusal paths write the outbox row **in the same transaction** as the state change; a deferred constraint trigger re-checks at COMMIT that a run is DECIDED/REJECTED if and only if its decision event exists, and that a late-refusal event only exists for a DECIDED run.
The event id is deterministic (`coordinator:v1:<runId>:<KIND>`; late refusals `…:RUN_LATE_REFUSAL:<decisionId>`) and **the payload is built by the database** from the run's own records plus `result`, so a replay finds the same row and another `result` is `PAYLOAD_MISMATCH`.
A run has at most one decision event. Delivery bookkeeping (`attempts`, `DISPATCHED`) is the only part of an event that may change, only through the dispatcher role's functions, one attempt at a time, and an event is dispatched only after at least one attempt.

### What an outbox event is, and what a dispatcher must verify

**An outbox event is a durable record that a coordinator transition happened. It is NOT, and must never be treated as, evidence that Authority authorized anything.** Its payload names no Authority ticket, capability, event id, action digest or subject, and `result`
is opaque JSON supplied by whoever held the claim. `RUN_APPROVED_DECIDED` means only: "N reviewer ids, asserted by the host, approved this run id, and a worker holding a live claim recorded a decision". A future dispatcher MUST, **before any external effect**:
1. verify the **Authority authorization** itself, bound to the specific action, subject and run (a valid decision/ticket/capability of the Authority engine) — the coordinator cannot supply it;
2. verify the **identity** of the approvers (authenticated, not host-asserted) and that they are **authorized** to approve this class of operation, and re-check the **policy** (quorum, requester ≠ approver);
3. re-read the run's decision log for any **refusal or revocation** after DECIDED — `RUN_LATE_REFUSAL` events record them durably, but a refusal can never cancel an effect that already ran, and a dispatcher that reads only one event would miss them;
4. check the **fencing epoch** and deduplicate by `event_id`, and make the external call idempotent or reconcilable (a paused worker may have acted already).
Nothing in this PR performs, schedules or authorizes an effect: the module has no network, process or file access.

## Tests (PostgreSQL 16; all in the `PostgreSQL 16` CI job; guard floor 154 → 277)

| File (tests) | What it pins |
|---|---|
| `policy.test.ts` (9, no DB) | the reference policy as an exhaustive pure table |
| `policyDifferential.test.ts` (2) | SQL `record_decision` == reference model over 750 seeded random steps (every disposition, state, version, approver set, event) and at the approver bound |
| `exploits.test.ts` (16) | **the exploits reported against the first draft**: each is replayed against the draft's own schema (kept as a control fixture: it SUCCEEDS there) and against this schema as each of the five roles (REFUSED); then the function API under attack: role-family matrix, internal helpers, escalation attempts, shadowing/search_path, injection strings, abusive arguments, the `KNOWN LIMIT` |
| `install.test.ts` (25) | dedicated owner, distinct roles, audit, 17 kinds of tampering detected, pre-existing schemas never adopted, policy minimum |
| `schemaGuards.test.ts` (16) | the second layer (triggers, constraints) with raw SQL as the administrator |
| `transitions.test.ts` (22) | policy end to end, B2/B3/B4, forbidden transitions, version control, idempotency, strict identifiers, bounds, error messages |
| `fencing.test.ts` (13) | epochs, stale workers, expired/released claims, shared worker ids, never-shorten renewals, 12 concurrent claimers, renewal-vs-takeover races |
| `outbox.test.ts` (10) | atomicity both ways (injected failures), deterministic id, replay payload, "not an authorization", dispatcher bookkeeping |
| `commitLoss.test.ts` (9) | 5 operations × 6 loss points (incl. COMMIT durable with the answer lost via EPIPE), Node transport errors vs SQLSTATEs, retry converges |
| `processes.test.ts` (7) | real OS processes: racing claimers, `SIGKILL` holding a lease, `SIGSTOP`/`SIGCONT` zombie fenced out, shared worker id, `SIGKILL` mid-transaction, a stuck lock turned into `LOCK_TIMEOUT`, 7 racing deciders |
| `isolation.test.ts` (3) | explicit READ COMMITTED on a REPEATABLE READ pool; module boundary |

Mutations (`scripts/coordinator-mutation-check.sh`, a CI step): 76 mutants over the store, the reference policy, the SQL functions, the SQL structure, the grants and the installer; every one must be killed.
Every test pool is capped at the connection budget (`docs/v1/PG_CONNECTION_BUDGET.md`). Timing: expiry is forced by the administrator wherever a test is about what happens after it; the few tests that straddle the real expiry assert invariants only.

## Known limits and residual risks

* **Identity**: see the first section. No authentication, no authorization of who may approve what, no separation between two people who share a role's credentials.
* **A hostile holder of a role can still**: hold a run's row lock by calling a function inside a transaction that it never commits (it can raise its own `idle_in_transaction_session_timeout`); flood a run with decisions up to the bounds (bounded, explicit `DECISION_LIMIT`); mark nothing it should not (`dispatcher` can only dispatch events that have an attempt, but it can lie that a delivery happened: delivery truth is the dispatcher's, not the database's).
  Operators should monitor idle-in-transaction sessions and terminate them; per-role `lock_timeout`/`idle_in_transaction_session_timeout` are defaults, not a defence against a hostile role.
* The sensitivity of an operation (ORDINARY vs SENSITIVE) is chosen by the requester role; the database enforces the quorum of the chosen class, not that the class is right.
* One run = one row lock: not designed for hot single-run contention beyond a handful of reviewers/workers per run (tested at 12–20 concurrent callers, 7 processes).
* `release_claim` retried after a committed release and a re-claim by someone else answers `STALE_FENCING` ("you hold nothing"): truthful, and harmless.
* `outbox_record_attempt` is a counter, at-least-once by nature (a retry after a lost acknowledgement counts twice).
* The audit and the installer run as an administrator; a superuser can bypass any of this (`session_replication_role`, ownership). The design assumes the application never holds such a role.
* A restore from backup can bring back older state and epochs; the outbox consumer (later PR) must treat `event_id` as the idempotency key and re-verify before acting.
* The database clock is trusted for leases. Error messages are generic (no identifier of another party); the raw database error is kept in `cause` and must not be forwarded to a client.
