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

| Role family | Can EXECUTE | Can do directly on the tables (SELECT, never the claim token hash) |
|---|---|---|
| `requester` | `create_run`, `request_approval` (with the digest of the action), `abort_run` (the requester of the run only) | SELECT |
| `reviewer`  | `record_decision` | SELECT |
| `worker`    | `claim_run`, `renew_claim`, `release_claim`, `complete_decision` (with the approved action and an opaque result) | SELECT |
| `dispatcher`| `outbox_record_attempt`, `outbox_mark_dispatched` | SELECT |
| `reader`    | nothing | SELECT |

**No role has INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER on any table, no privilege on any sequence, no CREATE in the schema, no membership of any role, nothing stronger than an ACCESS SHARE lock, and no read access to the claim token hash column.** Every mutation is a
`SECURITY DEFINER` function owned by the owner, with `search_path` pinned to the empty path (everything is schema-qualified), EXECUTE revoked from PUBLIC and granted to one family only. The functions:
validate identifiers strictly (never normalizing), lock the run row first (one lock order), **recompute the approval policy in the database**, check claims and fencing, **build the outbox payloads themselves**, and take every
timestamp and every sequence value from the server. The client supplies requests, never facts. `seq` columns are `GENERATED ALWAYS`; creation times are set by triggers; the outbox payload column is never an input. Every type name in a function body is `pg_catalog`-qualified, so a temporary table named like a built-in type (any role may create one: TEMP is a database default) cannot shadow it, and the store runs `DISCARD TEMP` at the start of every call as a second defence.
Row triggers and CHECK constraints remain as a **second layer** against mistakes on the owner side; `auditCoordinatorSchema` re-derives all of the above from the catalog.

Installation (`installCoordinatorSchema`) runs with an administrative connection, creates the objects as the owner, and stores the schema version, a fingerprint of the exact DDL of this build, and a **fingerprint of the live catalog** (function bodies, constraints, triggers, columns, indexes, the config row).
**It never trusts a pre-existing schema, and never executes anything that lives in one before checking what it is**: `schema_info` and `config` are read only after the catalog shows they are plain tables owned by the owner with the expected columns (a view or a function planted by someone holding CREATE on the database is reported, not run: this closes a path to code execution as the administrator found by the second review).
The audit (`auditCoordinatorSchema`, run by the installer on an existing schema and available to operators) reports: the owner of every object, version and both fingerprints, enabled triggers, SECURITY DEFINER and pinned `search_path` of the functions, nothing granted to PUBLIC, and, given the roles, every write privilege, sequence privilege, column privilege on the token hash, CREATE on the schema, role membership, elevated attributes and the exact EXECUTE set of each role (optionally `strictTemp`: no TEMP privilege on the database).
It is a point-in-time check by an administrator: a superuser can bypass or alter anything, including `schema_info`. There is no migration framework: another version is refused, not "upgraded".

Timeouts: the roles get server-side defaults (`lock_timeout` 5 s, `statement_timeout` 15 s, `idle_in_transaction_session_timeout` 30 s) and the store sets them per call (a stalled lock wait becomes the retryable `LOCK_TIMEOUT`); the store also enforces a **client-side deadline per call** (default 30 s) because a half-open network connection can swallow the answer to a COMMIT: the connection is then destroyed and the call fails with `CLIENT_TIMEOUT`, or with `COMMIT_UNCERTAIN` if COMMIT had been sent.
The GUCs are session-settable, so they bound a careless caller, **not a hostile role**: a holder of a role can still keep a run's row lock by sitting in an open transaction (see residual risks).

## State machine

```
PENDING ──requestApproval──► AWAITING_APPROVAL ──quorum──► APPROVED ──complete_decision (live claim, epoch, token)──► DECIDED  (+ outbox RUN_APPROVED_DECIDED)
   │ │                           │   ▲                         │ │
   │ │                           │   └── a revocation drops ───┘ │
   │ │                           │       below the quorum        │
   │ └── REJECT ──► REJECTED ◄───┴──────────── REJECT ───────────┘   (REJECTED is terminal; + outbox RUN_REJECTED, same transaction)
   └── abort / (any non-terminal) ──► ABORTED
```
Terminal: `REJECTED`, `DECIDED`, `ABORTED`. **Approval is bound to an action:** `request_approval` fixes the sha-256 digest of the action the approvers are asked about (immutable afterwards); `complete_decision` takes the exact action text and the database refuses it (`ACTION_MISMATCH`) unless it hashes to that digest, so a worker cannot decide a run with another action than the approved one. That does **not** prove the approvers saw that action: the host must show them the text whose digest it stored. **A refusal on a `PENDING` run (approval not requested yet) rejects it atomically; REJECTED is terminal for that run, a new request needs a NEW run.**
Transitions are enforced in the function (read under `FOR UPDATE`, written conditionally on the version), by the `runs_guard` trigger (transition table, version +1, quorum, recorded refusal, live claim) and by CHECK constraints.

## Approval policy (`record_decision` in SQL is the authority; `policy.ts` is its reference model, compared by a differential test over 750 random steps)

* **Quorum.** Minimum per sensitivity held by the database (ORDINARY 1 by default or 2 via the installation option, SENSITIVE always 2); a request may ask for more, never less; fixed when approval is requested and immutable. Only the run's requester may request approval.
* **Distinct approvers.** A reviewer counts at most once; a second approval by the same reviewer is **recorded and not applied** (`ALREADY_APPROVED`). **The requester of a run cannot approve it** (`REQUESTER_CANNOT_APPROVE`, recorded, never counted) but may refuse it.
* **Bounds.** At most 32 reviewers hold an active approval (`APPROVER_LIMIT`, recorded); a run keeps at most **1000 approval/revocation rows and, counted apart, 100 refusal rows** (`DECISION_LIMIT`, an explicit error, nothing recorded). Because the budgets are separate, a refusal never fails for the number of approvals or revocations recorded before it, before or after the run is terminal; only 100 refusals exhaust the refusal budget.
* **Refusal.** A REJECT is applied whenever the run is not yet decided — PENDING, AWAITING_APPROVAL or APPROVED, even after a full quorum — with its outbox event in the same transaction. A refusal that cannot be applied
  (run already DECIDED, REJECTED or ABORTED) is **recorded, returned with `lateRefusal: true`**, and after DECIDED it gets **its own durable event** `RUN_LATE_REFUSAL`. A **revocation** by an approver after DECIDED likewise gets a `RUN_LATE_REVOCATION` event (the approvers in the decision event are a snapshot taken at completion). Neither claims to cancel anything (`cancelsEffect: false`). It never fails because of the number of earlier approvals:
  its payload contains no approver list (size-independent) and its slots are reserved. An approval after a refusal is recorded and not applied.
* **Revocation.** A reviewer withdraws only their own active approval; below the quorum the run returns to AWAITING_APPROVAL and a worker's completion and renewals then fail (`ILLEGAL_TRANSITION`: stop working).
* **Identifiers.** Run, decision and worker ids: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` (no `:`, so the colon-separated event ids are injective). Actor ids (requester, reviewer): lowercase ASCII `^[a-z0-9][a-z0-9._@:+-]{0,127}$`. Anything else is **refused, never rewritten**, so `Alice`, `alice `, homoglyphs, control characters and lone surrogates cannot become extra approvers.
  `canonicalActorId()` lets a host map its own spellings deliberately before calling (it refuses non-ASCII input instead of folding it: the Kelvin sign would lowercase to `k`). `expectedVersion` should be omitted on a refusal: a stale one bounces the call.

## Claims and fencing

* A worker claims an `APPROVED` run: epoch 1, or the previous epoch + 1 after expiry or release. The holder is the pair **(workerId, secret claimToken)**. The token is a **bearer secret** (256 random bits from `newClaimToken()`, 43-128 URL-safe characters): the database hashes it itself, stores only the hash, and no application role can read the hash column, so nothing readable can be replayed as a credential (an earlier draft took the hash as the credential and let every role read it: pass-the-hash, found by two reviewers).
  Asking again with the same pair returns the same claim (a lost acknowledgement converges); **a second process that merely shares the workerId is refused everywhere (claim, renew, release, complete, and the replay of a completion)**. A live lease of another holder is `CLAIM_HELD`. The token travels as a bound parameter: it would appear in server logs if statement logging with parameters is enabled (do not enable it on this database).
* Every sensitive write of a worker reads the claim in the same transaction (epoch, worker, token, live lease). A worker that paused past its lease and wakes up is fenced out. A renewal never shortens a lease, is refused after expiry or release (`CLAIM_EXPIRED`) and once the run can no longer be decided.
  Leases are bounded (10 ms to 15 min). The database repeats the key checks: a run cannot become `DECIDED` without a live, unreleased claim of the stated epoch, and a live claim cannot be taken over.
* **Fencing protects database writes only.** A worker that is paused after it started an external effect, and fenced out afterwards, may already have done it, and its heir may do it again. Preventing duplicate external effects needs the epoch to travel with the effect (a later PR).
* Time is the database's `clock_timestamp()`; no worker clock matters. A step of the database clock (NTP, failover, restore) can expire or extend leases.

## Outbox

`complete_decision` and the refusal paths write the outbox row **in the same transaction** as the state change; a deferred constraint trigger re-checks at COMMIT that a run is DECIDED/REJECTED if and only if its decision event exists, and that a late-refusal event only exists for a DECIDED run.
The event id is deterministic (`coordinator:v1:<runId>:<KIND>`; late events `…:RUN_LATE_REFUSAL:<decisionId>` and `…:RUN_LATE_REVOCATION:<decisionId>`) and **the payload is built by the database** from the run's own records plus `result`: for a decision it carries the run id, the approvers (snapshot), the action digest, the requester, the fencing epoch and the opaque result. A replay finds the same row; another `result` or action is `PAYLOAD_MISMATCH` / `ACTION_MISMATCH`. `result` is strict JSON (no BigInt, NaN, undefined inside a structure, cycles, class instances, NUL or lone surrogates; at most 32 KB compact, 64 KB as stored).
A run has at most one decision event. Delivery bookkeeping (`attempts`, `DISPATCHED`) is the only part of an event that may change, only through the dispatcher role's functions, one attempt at a time, and an event is dispatched only after at least one attempt.

### What an outbox event is, and what a dispatcher must verify

**An outbox event is a durable record that a coordinator transition happened. It is NOT, and must never be treated as, evidence that Authority authorized anything.** Its payload names no Authority ticket, capability, event id, action digest or subject, and `result`
is opaque JSON supplied by whoever held the claim. `RUN_APPROVED_DECIDED` means only: "N reviewer ids, asserted by the host, approved this run id, and a worker holding a live claim recorded a decision". A future dispatcher MUST, **before any external effect**:
1. verify the **Authority authorization** itself, bound to the specific action, subject and run (a valid decision/ticket/capability of the Authority engine) — the coordinator cannot supply it; the event only carries a digest of the *approved action text*, which the dispatcher must compare with the action it is about to perform;
2. verify the **identity** of the approvers (authenticated, not host-asserted) and that they are **authorized** to approve this class of operation, and re-check the **policy** (quorum, requester ≠ approver; `requestedBy` is in the event, but it too is host-asserted);
3. re-read the run's decision log and its events for any **refusal or revocation** after DECIDED (`RUN_LATE_REFUSAL`, `RUN_LATE_REVOCATION`), knowing that **the check is inherently racy** (a refusal can arrive after the re-read and before the effect) and can never cancel an effect that already ran: the effect must be idempotent, reversible or reconcilable, and the refusal path must be able to compensate;
4. check the **fencing epoch** (it is in the event) against the run's current claim and deduplicate by `event_id`: fencing covers database writes only, and a paused worker may already have acted;
5. treat the `result` as **untrusted data written by a worker after approval**, covered by no approver;
6. account for **backup/restore** (an older state and epochs can come back) and for **clock** trust (leases use the database clock);
7. note that a revoke-then-re-approve cycle keeps the same claim and epoch (the claim is not invalidated, only made unusable while the run is not APPROVED): a worker told to stop by a failed renewal can resume after re-approval.
Nothing in this PR performs, schedules or authorizes an effect: the module itself calls no network, process or file API (its only I/O is through the database pools its caller hands it).

## Tests (PostgreSQL 16; all in the `PostgreSQL 16` CI job; guard floor 154 → 308)

| File (tests) | What it pins |
|---|---|
| `policy.test.ts` (9, no DB) | the reference policy as an exhaustive pure table |
| `policyDifferential.test.ts` (2) | SQL `record_decision` == reference model over 750 seeded random steps (every disposition, state, version, approver set, event incl. late events) and at the approver bound |
| `exploits.test.ts` (18) | **the exploits reported against the first draft**: each is replayed against the draft's own schema (kept as a control fixture: it SUCCEEDS there) and against this schema as each of the five roles (REFUSED); then the function API under attack: role-family matrix, internal helpers, escalation attempts, shadowing/search_path, temporary tables named like types, injection strings, abusive arguments, pass-the-hash, the `KNOWN LIMIT` |
| `install.test.ts` (29) | dedicated owner, distinct roles, audit, 17 kinds of tampering, catalog-fingerprint tampering (function body, CHECK, UNIQUE, index, config, default), role hardening, strict TEMP in a scratch database, a hostile pre-existing schema that must not run code as the administrator, pre-existing schemas never adopted, policy minimum |
| `schemaGuards.test.ts` (16) | the second layer (triggers, constraints) with raw SQL as the administrator |
| `transitions.test.ts` (30) | policy end to end, B2/B3/B4 (incl. exact bounds 1000/100 and late events), action binding, forbidden transitions, version control, idempotency, strict identifiers and strict JSON, error messages |
| `fencing.test.ts` (13) | epochs, stale workers, expired/released claims, shared worker ids, never-shorten renewals, 12 concurrent claimers, renewal-vs-takeover races |
| `outbox.test.ts` (10) | atomicity both ways (injected failures), deterministic id, replay payload, "not an authorization", dispatcher bookkeeping |
| `commitLoss.test.ts` (17) | 9 operations × 6 loss points (incl. COMMIT durable with the answer lost via EPIPE), Node transport errors vs SQLSTATEs, discarded clients (also when ROLLBACK itself fails), exact per-call settings, a black-holed COMMIT answer (client deadline), retry converges |
| `processes.test.ts` (7) | real OS processes: racing claimers, `SIGKILL` holding a lease, `SIGSTOP`/`SIGCONT` zombie fenced out, shared worker id, `SIGKILL` mid-transaction (blocked state read from the server, not guessed), a stuck lock turned into `LOCK_TIMEOUT`, 7 racing deciders |
| `isolation.test.ts` (3) | explicit READ COMMITTED on a REPEATABLE READ pool; module boundary |

Mutations (`scripts/coordinator-mutation-check.sh`, a CI step): 101 mutants over the store, the reference policy, the SQL functions, the SQL structure, the grants, the installer and the audit; every one must be killed. The run disables the harness's own audit precondition
(`COORDINATOR_TEST_NO_AUDIT=1`) so that a mutant is killed by a behaviour test, not hidden behind a setup failure. The test harness also cleans up its schema and roles when setup fails. Every test pool is capped at the connection budget (`docs/v1/PG_CONNECTION_BUDGET.md`).
Timing: expiry is forced by the administrator wherever a test is about what happens after it, blocked states are read from `pg_stat_activity`, and the few tests that straddle the real expiry assert invariants only (they pass vacuously on a very slow machine rather than flake).

## Known limits and residual risks

* **Identity**: see the first section. No authentication, no authorization of who may approve what, no separation between two people who share a role's credentials.
* **Role credentials are bearer credentials**: whoever holds the reviewer role can assert any reviewer id; whoever holds the requester role can create runs (squatting run ids, unbounded count) and choose the sensitivity and the action digest of a run it requested; whoever holds the worker role and a claim token can decide with a result of its choice (the approved action is bound, the result is not).
* **A hostile holder of a role can still**: hold a run's row lock by calling a function inside a transaction that it never commits (it can raise its own `idle_in_transaction_session_timeout`); flood a run with decisions up to the bounds (bounded, explicit `DECISION_LIMIT`); mark nothing it should not (`dispatcher` can only dispatch events that have an attempt, but it can lie that a delivery happened: delivery truth is the dispatcher's, not the database's).
  Operators should monitor idle-in-transaction sessions and terminate them; per-role `lock_timeout`/`idle_in_transaction_session_timeout` are defaults, not a defence against a hostile role.
* The sensitivity of an operation (ORDINARY vs SENSITIVE) is chosen by the requester role; the database enforces the quorum of the chosen class, not that the class is right.
* One run = one row lock: not designed for hot single-run contention beyond a handful of reviewers/workers per run (tested at 12–20 concurrent callers, 7 processes).
* `release_claim` retried after a committed release and a re-claim by someone else answers `STALE_FENCING` ("you hold nothing"): truthful, and harmless.
* `outbox_record_attempt` is a counter, at-least-once by nature (a retry after a lost acknowledgement counts twice).
* The audit and the installer run as an administrator; a superuser can bypass any of this (`session_replication_role`, ownership), including rewriting `schema_info`. The design assumes the application never holds such a role. `TEMP` is granted to PUBLIC by PostgreSQL on every database: the functions are immune to temporary-table shadowing, but operators who want roles unable to create temporary objects must `REVOKE TEMP ON DATABASE … FROM PUBLIC` (this affects every user of the database) and can verify it with the strict audit.
* A restore from backup can bring back older state and epochs; the outbox consumer (later PR) must treat `event_id` as the idempotency key and re-verify before acting.
* The database clock is trusted for leases. Error messages are generic (no identifier of another party); the raw database error is kept in `cause` and must not be forwarded to a client.
