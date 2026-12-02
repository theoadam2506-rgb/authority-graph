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

## Blocking limits for real effects (what #51 cannot guarantee)

These are **blocking limits for real effects**: until each is closed by a later PR (and reviewed), no real external effect may be driven from this module, and nothing may be described as a production approval flow.

| # | Invariant that is NOT guaranteed here | Why | What closes it |
|---|---|---|---|
| L1 | That a reviewer is who they claim to be | reviewer ids are host assertions; the SQL roles separate duties, not people; a holder of the reviewer role can assert any id (tests named `KNOWN LIMIT`) | OIDC authentication of approvers, bound to the approval (PR 3 of the plan) |
| L2 | That a reviewer is ENTITLED to approve this class of operation | no entitlement model | OIDC claims mapped by a policy (PR 3) |
| L3 | That a decision corresponds to an effective Authority authorization | no link to any Authority ticket, capability or event; `result` is worker-written opaque data | the dispatcher PR (PR 1) must verify the Authority authorization itself |
| L4 | That no refusal or revocation can arrive between the dispatcher's last check and the external effect | an external effect cannot be made atomic with a database transaction; `dispatchGate` and the refused attempt close the window up to the attempt, not after it | idempotent / reversible / reconcilable effects and a provider-side compare-and-set (PR 2) |
| L5 | That an effect already engaged can be called back | a late refusal is recorded durably (`cancelsEffect: false`), the run's latch is raised, nothing is undone | reconciliation of uncertain effects (PR 2) |
| L6 | That a paused or fenced-out worker did not already act | fencing protects database writes only | the fencing epoch travelling with the effect (PR 2) |
| L7 | That the requester classified the operation correctly (ORDINARY vs SENSITIVE) | chosen by the requester role | a policy owned outside the requester (PR 3) |
| L8 | That the approvers saw the action whose digest was approved | the digest binds the completion to the approved bytes, not the approvers to the screen | the host UI + authenticated approvals (PR 3) |

**This module is NOT an approval system for production**, and this document, the code and the tests deliberately say so everywhere.

### Late signals: the latch, the gate and the saturation policy

A refusal, or a revocation by an approver, that arrives AFTER the decision cannot undo it, but it must never be lost, never fail, and never let the decision go on as if nothing had happened:
* it raises a **latch** on the run (`late_refusal_count`, `late_revocation_count`: monotonic counters, only a DECIDED run can carry them, the guard trigger accepts nothing else than "+1 at a time"), in the SAME transaction as its decision row and its durable event;
* the latch is **not subject to any row budget**: when the refusal budget (100 rows) or the approval/revocation budget (1000 rows) is exhausted, the signal is answered explicitly (`NOT_RECORDED:REFUSAL_BUDGET_EXHAUSTED` / `…REVOCATION…`), stores no row and no event, **and still raises the latch** — never an error, never silence;
* `dispatchGate(runId)` is what a dispatcher reads right before it acts: it is `blocked` for an unknown run, a run that is not DECIDED/APPROVED, or any non-zero latch; and `outbox_record_attempt` **refuses** (`BLOCKED_BY_LATE_SIGNAL`) to record an attempt for the decision event of a contested run, atomically with the signal (the signal takes the run lock; the attempt reads it under a share lock).
  A dispatcher that records an attempt BEFORE it acts is therefore stopped by the database, not only by its own discipline; `markOutboxDispatched` is never refused (a delivered effect is a fact, and hiding it would invite a second delivery).
* **Limits, stated plainly**: a signal committed after the attempt cannot stop an effect that is about to run or has run; the gate is advisory the instant after it is read. A dispatcher MUST re-check the gate immediately before acting, MUST make the effect idempotent/reconcilable, and MUST treat a contested run (`lateRefusalCount`/`lateRevocationCount` > 0) as a reconciliation case. A retry of an overflowed signal after a lost acknowledgement counts twice (the counter has no idempotency key; the rows do).

## Security model

One dedicated schema (`authority_coordinator` by default), **owned by a dedicated OWNER role** that is `NOLOGIN`, not superuser, and never used by the application (the installer refuses any other kind of
owner). The application connects with **six distinct role families**, each with its own pool; none is the owner, none is `public`, none may be a superuser (the grants refuse it):

| Role family | Can EXECUTE | Can do directly on the tables (SELECT, never the claim token hash) |
|---|---|---|
| `requester` | `create_run`, `request_approval` (with the digest of the action), `abort_run` (the requester of the run only) | SELECT |
| `reviewer`  | `record_decision` | SELECT |
| `worker`    | `claim_run`, `renew_claim`, `release_claim`, `complete_decision` (with the approved action and an opaque result) | SELECT |
| `dispatcher`| `outbox_record_attempt`, `outbox_mark_dispatched`, `outbox_cancel`, `outbox_mark_uncertain` | SELECT |
| `operator`  | `outbox_resolve_uncertain` (audited closure of an UNCERTAIN delivery) | SELECT |
| `reader`    | nothing | SELECT |

**No role has INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER on any table, no privilege on any sequence, no CREATE in the schema, no membership of any role, nothing stronger than an ACCESS SHARE lock, and no read access to the claim token hash column.** Every mutation is a
`SECURITY DEFINER` function owned by the owner, with `search_path` pinned to the empty path (everything is schema-qualified), EXECUTE revoked from PUBLIC and granted to one family only. The functions:
validate identifiers strictly (never normalizing), lock the run row first (one lock order), **recompute the approval policy in the database**, check claims and fencing, **build the outbox payloads themselves**, and take every
timestamp and every sequence value from the server. The client supplies requests, never facts. `seq` columns are `GENERATED ALWAYS`; creation times are set by triggers; the outbox payload column is never an input. Every type name used in a function body (declarations, casts) is `pg_catalog`-qualified, so a temporary table named like a built-in type (any role may create one: TEMP is a database default) cannot shadow it. This is checked by a static test over every function's source and by behavioural tests that shadow `record`, `text` and other names as the dispatcher and operator roles; the store also runs `DISCARD TEMP` at the start of every call as a second defence. The static test covers declarations and `::` casts, not every possible syntax.
Row triggers and CHECK constraints remain as a **second layer** against mistakes on the owner side; `auditCoordinatorSchema` re-derives all of the above from the catalog.

Installation (`installCoordinatorSchema`) runs with an administrative connection, creates the objects as the owner and stores the schema version. **It stores no fingerprint of itself and believes none**: a schema can write its own.

### Trust boundary of the installer and the audit

* **Trusted, entirely:** the build (this code and its DDL) and the administrator connection that runs the installer or the audit. A compromise of either cannot be detected from inside the database.
* **Not trusted, whatever it contains:** the schema being audited.
* **The reference lives outside the audited schema.** `auditCoordinatorSchema` derives it from the build: the build's own DDL (and, given the roles, its grants and role settings) is installed in a **throwaway schema inside a rolled-back SAVEPOINT**, then described with exactly the same catalog-only queries as the live schema (schema and role names tokenized). The two descriptions must be **identical**: owners, ACLs of every relation and column, columns, constraints, indexes, triggers (with their enabled state), function bodies, owners, `SECURITY DEFINER`, `search_path`, EXECUTE ACLs, sequences (type, start, increment, bounds, cycle), columns (type, collation, statistics target, options), table persistence (UNLOGGED), publications, schema-scoped default privileges, role settings. Views, materialized views, rules, row-level-security policies, inheritance, partitions, and objects of the kinds listed (operators, collations, text-search objects, extended statistics, conversions, operator classes and families) are differences by construction. **The list is finite: an object kind or catalog attribute that `describeSchema` does not read is NOT covered** (two such blind spots were found by the cold review of this revision and closed; others may exist). Alternatively the operator may pin a fingerprint computed at release time by `referenceFingerprint` (for the PostgreSQL major version in use) and avoid creating a scratch schema.
* **Nothing from the audited schema is executed before it matches.** The description reads only `pg_catalog`. Only after a match are two plain tables, now verified (owner-owned, no policy, no rule, no view), read for the schema version and the ordinary minimum. A view or function planted by someone holding CREATE on the database is reported, never run as the administrator.
* **The owner's `DEFAULT PRIVILEGES` (global or per schema) are refused absolutely**: they apply to every object the build creates as the owner, in the live schema and in the derived reference alike, so a comparison cannot see them (found by the review: a former member of the owner role could leave default grants that survive its removal). `max_prepared_transactions` must be 0 (a prepared transaction outlives its session and the lease of its claim).
* **Roles are checked absolutely, not against a reference** (a reference derived from the live roles could not judge their own attributes): the owner is `NOLOGIN`, not superuser, without elevated attributes, a member of nobody, and **nobody is a member of it** (membership with SET or ADMIN rights is the key to the schema); the application roles are plain, members of nobody, and cannot CREATE in the database.
* **Out of scope (an administrator's responsibility):** event triggers, extensions, other schemas, `pg_hba.conf`, anything a superuser does after the audit, and the `TEMP` privilege that PostgreSQL grants to PUBLIC by default (reported only with `strictTemp`). A superuser can bypass all of it. The audit is a point-in-time check; there is no migration framework (another version is refused).
* A derived reference needs a connection allowed to create a schema owned by the owner role; without that right the audit says so and refuses to conclude (pin a fingerprint instead). The reference proves the schema is the one THIS BUILD would create; it does not prove that the build is the one that was reviewed.

Timeouts and deadlines: the roles get server-side defaults (`lock_timeout` 5 s, `statement_timeout` 15 s, `idle_in_transaction_session_timeout` 30 s) and the store sets them per call (a stalled lock wait becomes the retryable `LOCK_TIMEOUT`). The store also enforces **one client-side deadline per call** (default 30 s) that covers **connection acquisition, every statement (reads included), COMMIT and the ROLLBACK**. Three outcomes are told apart:
* a **definite SQL answer** (a `DatabaseError`: the server said it) is a typed domain error, or a generic one;
* a **local expiry before COMMIT** is `CLIENT_TIMEOUT`: nothing was committed (the connection is destroyed, so the server rolls back); for a read the answer is simply unknown;
* a **local expiry or a transport failure after COMMIT was sent** is `COMMIT_UNCERTAIN`: the write may or may not be durable; every write is retry-safe and converges. A `FATAL` or `PANIC` after COMMIT was sent is also `COMMIT_UNCERTAIN` whatever its SQLSTATE (the session or the server ended, possibly during the WAL flush);
* a connection lost **before** COMMIT was sent is `CONNECTION_LOST` (typed: nothing was committed; retry).
A client whose state is unknown is never returned to the pool; a connection that arrives after the deadline was never used by the call and goes back to the pool intact (destroying it would cost one reconnection per expired waiter); a rollback that hangs destroys the client while the ORIGINAL answer is still what the caller gets, and no timer or listener is left behind. The GUCs are session-settable, so they bound a careless caller, **not a hostile role**: a holder of a role can still keep a run's row lock by sitting in an open transaction (see residual risks).

### Isolation level

The functions' guarantees (the run row lock serializes claim operations, a claim read is current) assume **READ COMMITTED**. Under REPEATABLE READ or SERIALIZABLE a transaction opened before another session's release or takeover could still read the old claim and decide with it. Every API function therefore refuses any other level (`ISOLATION_LEVEL`) as its first statement, `complete_decision` re-reads and locks the current claim, and the store opens READ COMMITTED explicitly (also on a pool whose default is REPEATABLE READ). SERIALIZABLE was examined and not adopted: the functions already serialize on the run row, and serialization failures (40001) would add retry cases without protecting an invariant that the row lock does not. A caller that wants another level gets an error, not a weaker guarantee.

## Deployment contract (what the operator must provide, and exactly what the audit checks)

**Trust assumptions.** (1) **PostgreSQL itself** is correct and the server is not compromised; `fsync` and `full_page_writes` are on. (2) **The schema owner role** is a dedicated NOLOGIN, non-superuser role used only by the installer; **nobody** is a member of it (or was: a former member may have left residue the audit cannot always see, notably rows, see below); it holds no CREATE right on the database or on any other schema and owns nothing outside the coordinator schema (**one owner per coordinator schema**). (3) **The six application roles** are plain LOGIN roles, each used by one kind of service with its own credentials; none is a superuser, none holds `CREATE` on the database, none may `SET session_replication_role` or load libraries. (4) **The installing administrator and the operator role** are trusted: an administrator can rewrite anything, and `outbox_resolve_uncertain` is an assertion by whoever holds it. (5) **The database has no database-wide or cluster-wide setting** that changes session behaviour (`session_replication_role`, `synchronous_commit`, preload libraries).

**What `auditCoordinatorSchema` verifies, and nothing more** (always with the six roles: an audit without them is refused, as is the re-install of an existing schema): the live catalog of the schema equals the one this build derives (the attribute list in "Trust boundary" above); the owner and the roles are plain, in no membership, and not able to create objects in the database; the owner has no CREATE on any other schema and owns nothing outside the schema; the owner has no default privileges; no database-wide `session_replication_role`, `synchronous_commit` or preload setting; no application role or the owner may `SET` the parameters that disable triggers or load code; `fsync`, `full_page_writes` and `max_prepared_transactions` have their safe values; with `strictTemp`, no TEMP privilege. **It does not verify**: the rows of the tables (a former member of the owner role, or an administrator, may have written rows with triggers disabled: a consumer must re-verify what it acts on, see L3), anything a superuser can still change after the audit, `pg_hba.conf`, event triggers, extensions, the physical durability of the storage, or replication.

**Durability and failover.** The store runs every transaction with `synchronous_commit = on` and checks that it is in effect; the audit refuses a database-wide `off`. `on` is local durability unless synchronous replication is configured: after a **failover to an asynchronous replica, or a restore from backup, an acknowledged attempt, decision or latch increment can disappear**, an event can read as PENDING with zero attempts and be cancelled although an effect was engaged, and epochs can be reused. The database cannot detect this. A dispatcher must treat a restore or a failover as a reconciliation event for every effect it engaged since the restore point, and an operator who needs the guarantee must run synchronous replication (`synchronous_standby_names`, `remote_apply`) and accept its cost.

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

* **Lease contract: cooperative worker versus hostile worker.** The lease is checked when `complete_decision` runs, and again by a deferred constraint trigger when the transaction commits (a lost lease is then `CLAIM_EXPIRED`, nothing is committed). **The second check is best effort, NOT a guarantee.** A session may run `SET CONSTRAINTS <schema>.runs_outbox_pairing IMMEDIATE` (it needs no privilege): the trigger then fires at statement time, while the lease is still live, and never again at COMMIT. A hostile worker can therefore call `complete_decision`, keep its transaction open past its lease and commit later (pinned by the test named `KNOWN LIMIT`). Nobody else can act on the run meanwhile (the worker holds the run lock; an heir waits until `lock_timeout`), so no second decision can interleave, but the documented guarantee "an expired lease at COMMIT means no decision" does **not** hold against a worker that wants to defeat it. What holds: a **cooperative** worker that stalls past its lease is refused at COMMIT; a worker whose lease was taken over, released, or never held is refused at the call; and the lock a hostile worker holds is bounded only by `idle_in_transaction_session_timeout`, which the role may raise (see residual risks). A decision's validity must not be inferred from its COMMIT time; a dispatcher that needs that must not rely on this check.
* A worker claims an `APPROVED` run: epoch 1, or the previous epoch + 1 after expiry or release. The holder is the pair **(workerId, secret claimToken)**. The token is a **bearer secret** (256 random bits from `newClaimToken()`, 43-128 URL-safe characters): the database hashes it itself, stores only the hash, and no application role can read the hash column, so nothing readable can be replayed as a credential (an earlier draft took the hash as the credential and let every role read it: pass-the-hash, found by two reviewers).
  Asking again with the same pair returns the same claim (a lost acknowledgement converges); **a second process that merely shares the workerId is refused everywhere (claim, renew, release, complete, and the replay of a completion)**. A live lease of another holder is `CLAIM_HELD`. The token travels as a bound parameter: it would appear in server logs if statement logging with parameters is enabled (do not enable it on this database).
* Every sensitive write of a worker reads the claim in the same transaction (epoch, worker, token, live lease). A worker that paused past its lease and wakes up is fenced out. A renewal never shortens a lease, is refused after expiry or release (`CLAIM_EXPIRED`) and once the run can no longer be decided.
  Leases are bounded (10 ms to 15 min). The database repeats the key checks: a run cannot become `DECIDED` without a live, unreleased claim of the stated epoch, and a live claim cannot be taken over.
* **Fencing protects database writes only.** A worker that is paused after it started an external effect, and fenced out afterwards, may already have done it, and its heir may do it again. Preventing duplicate external effects needs the epoch to travel with the effect (a later PR).
* Time is the database's `clock_timestamp()`; no worker clock matters. A step of the database clock (NTP, failover, restore) can expire or extend leases.

## Outbox

`complete_decision` and the refusal paths write the outbox row **in the same transaction** as the state change; a deferred constraint trigger re-checks at COMMIT that a run is DECIDED/REJECTED if and only if its decision event exists, and that a late-refusal event only exists for a DECIDED run.
The event id is deterministic (`coordinator:v1:<runId>:<KIND>`; late events `…:RUN_LATE_REFUSAL:<decisionId>` and `…:RUN_LATE_REVOCATION:<decisionId>`) and **the payload is built by the database** from the run's own records plus `result`: for a decision it carries the run id, the approvers (snapshot), the action digest, the requester, the fencing epoch and the opaque result. A replay finds the same row; another `result` or action is `PAYLOAD_MISMATCH` / `ACTION_MISMATCH`. `result` is strict JSON (no BigInt, NaN, undefined inside a structure, cycles, class instances, NUL or lone surrogates; at most 32 KB compact, 64 KB as stored).
A run has at most one decision event. Only the delivery bookkeeping of an event may change, only through the dispatcher and operator functions.

### Delivery states (what can be claimed about an event)

| State | Meaning | Leaves to |
|---|---|---|
| `PENDING` | not delivered as far as the database knows (possibly attempted) | `DISPATCHED`, `CANCELLED` (only with **zero** attempts), `UNCERTAIN` |
| `DISPATCHED` | delivery confirmed | final |
| `CANCELLED` | withdrawn when **no attempt had been recorded**; this proves nothing about a dispatcher that acted without recording an attempt first (that discipline is the dispatcher's, not the database's) | final |
| `UNCERTAIN` | attempted, outcome unknown | `DISPATCHED` (confirmed), `RESOLVED_NOT_DELIVERED` (operator, audited) |
| `RESOLVED_NOT_DELIVERED` | an operator closed an UNCERTAIN delivery as not delivered, with evidence | final |

**An uncertain delivery can never become `CANCELLED` or `PENDING`, and no transition turns it into a guaranteed non-delivery on its own.** Closing it is an explicit administrative act by the `operator` role (`outbox_resolve_uncertain`: resolution `DELIVERED` or `NOT_DELIVERED`, an actor and 10 to 2000 characters of evidence). It rewrites nothing: every status change is appended to the append-only `outbox_history` (who, when, from, to, attempts at that time, note), so the UNCERTAIN period stays visible. The database records that an operator **asserted** non-delivery; it cannot verify it. An attempt on an UNCERTAIN event is refused (`UNCERTAIN_EVENT`); a confirmation of delivery is never refused because of a late signal (a delivered effect is a fact; hiding it would invite a second delivery).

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

## Tests (PostgreSQL 16; all in the `PostgreSQL 16` CI job; guard floor 154 → 409)

| File (tests) | What it pins |
|---|---|
| `policy.test.ts` (9, no DB) | the reference policy as an exhaustive pure table |
| `policyDifferential.test.ts` (2) | SQL `record_decision` == reference model over 750 seeded random steps (every disposition, state, version, approver set, event incl. late events) and at the approver bound |
| `dispatchSafety.test.ts` (19) | between the decision and the effect: the latch, the gate, the refused attempt, the effect that cannot be called back (`KNOWN LIMIT`), saturation of the 100-refusal and 1000-row budgets (sequential and 150 concurrent refusals), transactionality of the latch, hostile role holders (impersonation of approvers, of the requester separation, forged refusals, worker imposters) and the honesty of the docs |
| `exploits.test.ts` (18) | **the exploits reported against the first draft**: each is replayed against the draft's own schema (kept as a control fixture: it SUCCEEDS there) and against this schema as each of the six roles (REFUSED); then the function API under attack: role-family matrix, internal helpers, escalation attempts, shadowing/search_path, temporary tables named like types, injection strings, abusive arguments, pass-the-hash, the `KNOWN LIMIT` |
| `install.test.ts` (58) | dedicated owner, distinct roles, the derived reference (clean install matches; each kind of tampering is a difference: function body, CHECK, UNIQUE, index, trigger disabled or replaced, column ACL, default privilege, role setting, view/rule/policy/inheritance/extra object), the escalation PoCs of the review (owner membership with and without admin rights, a trapped catalog whose `schema_info` is a view, a planted function), pinned fingerprints, strict TEMP, pre-existing schemas never adopted without matching, policy minimum |
| `isolationFencing.test.ts` (6) | REPEATABLE READ and SERIALIZABLE transactions opened before a lease takeover: a stale worker never decides |
| `deliveryStates.test.ts` (9) | the delivery state machine, UNCERTAIN never CANCELLED or PENDING, operator closure with evidence, append-only history, privileges of the dispatcher and operator roles |
| `deadlines.test.ts` (7) | a TCP proxy that swallows server answers: local expiry before COMMIT, COMMIT without answer, exhausted pool, a hanging ROLLBACK, bounded reads, no leaked connection, timer or open transaction |
| `auditBlindSpots.test.ts` (12) | blind spots found by the cold review: the owner's default privileges, sequence parameters, collations and statistics targets, UNLOGGED tables, objects of other kinds in the schema; the COMMIT-time lease check |
| `killers.test.ts` (19) | behaviours that surviving mutants showed to be unpinned: attempt and signal ordering under uncommitted locks (both directions), the three budget classes, saturation asymmetry, decision-id reuse, raw SQL input checks, client input checks, strict JSON read-once, replay after a late signal |
| `schemaGuards.test.ts` (16) | the second layer (triggers, constraints) with raw SQL as the administrator |
| `transitions.test.ts` (30) | policy end to end, B2/B3/B4 (incl. exact bounds 1000/100 and late events), action binding, forbidden transitions, version control, idempotency, strict identifiers and strict JSON, error messages |
| `fencing.test.ts` (13) | epochs, stale workers, expired/released claims, shared worker ids, never-shorten renewals, 12 concurrent claimers, renewal-vs-takeover races |
| `outbox.test.ts` (10) | atomicity both ways (injected failures), deterministic id, replay payload, "not an authorization", dispatcher bookkeeping |
| `commitLoss.test.ts` (17) | 9 operations × 6 loss points (incl. COMMIT durable with the answer lost via EPIPE), Node transport errors vs SQLSTATEs, discarded clients (also when ROLLBACK itself fails), exact per-call settings, a black-holed COMMIT answer (client deadline), retry converges |
| `processes.test.ts` (7) | real OS processes: racing claimers, `SIGKILL` holding a lease, `SIGSTOP`/`SIGCONT` zombie fenced out, shared worker id, `SIGKILL` mid-transaction (blocked state read from the server, not guessed), a stuck lock turned into `LOCK_TIMEOUT`, 7 racing deciders |
| `isolation.test.ts` (3) | explicit READ COMMITTED on a REPEATABLE READ pool; module boundary |

Mutations (`scripts/coordinator-mutation-check.sh`, a CI step): 161 mutants over the store, the reference policy, the SQL functions, the SQL structure, the delivery state machine, the grants, the installer and the audit; every one must be killed. Equivalent mutants, if any, are listed in the PR with a justification, not hidden in the script. The run disables the harness's own audit precondition (`COORDINATOR_TEST_NO_AUDIT=1`) so that a mutant is killed by a behaviour test, not hidden behind a setup failure. Every test pool is capped at the connection budget (`docs/v1/PG_CONNECTION_BUDGET.md`).
Timing: expiry is forced by the administrator wherever a test is about what happens after it, blocked states are read from `pg_stat_activity`, and the few tests that straddle the real expiry assert invariants only (they pass vacuously on a very slow machine rather than flake).

## Known limits and residual risks

* **Fencing, precisely**: it protects database writes. It does not stop a worker that already left the database with a stale epoch; it does not stop a restore from bringing an old epoch back.
* **Late refusals and revocations**: durable, never lost, never undoing anything. They raise a latch that blocks the NEXT attempt, not an effect already running. The latch counters are not an idempotency-keyed log: a retry of a signal whose answer was `NOT_RECORDED:*` counts twice. A holder of the reviewer role can permanently latch a DECIDED run by sending a refusal (a denial of service on that run, never an authorization). A restore from backup erases latch counters raised after the backup.
* **Replicas**: the reader role on a streaming replica can read a state older than the primary's; a dispatcher must read the gate on the primary.
* **The dispatcher role may cancel any PENDING event with no attempt, including `RUN_REJECTED` and `RUN_LATE_REFUSAL` events**: such an event is then never delivered (the run state and the latch still record the refusal). A consumer must derive refusals from the run, not only from delivered events.
* **Delivery facts of the owner side are not protected from the owner**: as the table owner (or an administrator with triggers disabled) one can rewrite statuses and insert history rows without a trace; that is the trusted-administrator boundary above, not a property of the triggers.
* **Operator closure is an assertion**: `RESOLVED_NOT_DELIVERED` records who said the delivery did not happen, with their evidence. It is only as good as the operator's check against the provider.
* **Identity**: see the first section. No authentication, no authorization of who may approve what, no separation between two people who share a role's credentials.
* **Role credentials are bearer credentials**: whoever holds the reviewer role can assert any reviewer id; whoever holds the requester role can create runs (squatting run ids, unbounded count) and choose the sensitivity and the action digest of a run it requested; whoever holds the worker role and a claim token can decide with a result of its choice (the approved action is bound, the result is not).
* **A hostile holder of a role can still**: hold a run's row lock by calling a function inside a transaction that it never commits (it can raise its own `idle_in_transaction_session_timeout`); flood a run with decisions up to the bounds (bounded, explicit `DECISION_LIMIT`); mark nothing it should not (`dispatcher` can only dispatch events that have an attempt, but it can lie that a delivery happened: delivery truth is the dispatcher's, not the database's).
  Operators should monitor idle-in-transaction sessions and terminate them; per-role `lock_timeout`/`idle_in_transaction_session_timeout` are defaults, not a defence against a hostile role.
* The sensitivity of an operation (ORDINARY vs SENSITIVE) is chosen by the requester role; the database enforces the quorum of the chosen class, not that the class is right.
* One run = one row lock: not designed for hot single-run contention beyond a handful of reviewers/workers per run (tested at 12–20 concurrent callers, 7 processes).
* `release_claim` retried after a committed release and a re-claim by someone else answers `STALE_FENCING` ("you hold nothing"): truthful, and harmless.
* `outbox_record_attempt` is a counter, at-least-once by nature (a retry after a lost acknowledgement counts twice).
* The audit and the installer run as an administrator; a superuser can bypass any of this (`session_replication_role`, ownership). The design assumes the application never holds such a role. `TEMP` is granted to PUBLIC by PostgreSQL on every database: the functions are immune to temporary-table shadowing, but operators who want roles unable to create temporary objects must `REVOKE TEMP ON DATABASE … FROM PUBLIC` (this affects every user of the database) and can verify it with the strict audit.
* A restore from backup can bring back older state and epochs; the outbox consumer (later PR) must treat `event_id` as the idempotency key and re-verify before acting.
* The database clock is trusted for leases. Error messages are generic (no identifier of another party); the raw database error is kept in `cause` and must not be forwarded to a client.
