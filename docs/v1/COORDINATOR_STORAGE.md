# Durable coordinator — PostgreSQL storage (first production PR, Draft)

Scope: **schema and storage only**, in an isolated module `src/coordinator/`. Nothing in the engine, the SDK, `SPEC.md` or the public package changes (the SDK package is built
from `src/sdk/index.ts` only; a test pins that nothing outside `src/coordinator` mentions the module). The OpenAI Agents SDK example of PR #41 stays an experimental reference.

## What this is not (read first)

* **Reviewer identities are host assertions.** `decisions.identity_assurance` is pinned by a `CHECK` to `'HOST_ASSERTED'`: the database refuses any other value. Nothing here
  authenticates a person; there is no OIDC, no signature, no replay protection of an approval. **This version must not be described as authenticated.** The PR that adds OIDC
  changes that constraint on purpose (see `OIDC_KMS_COMPARISON.md`).
* **No snapshot protection, no reconciliation of external effects, no delivery of the outbox to Authority.** The outbox is *written* atomically with the decision; nothing sends it.
  The confirmation of the Authority write and its reconciliation are a later PR.
* **No exactly-once claim.** Every operation is retry-safe (idempotent or conditional), and an uncertain `COMMIT` is reported as `COMMIT_UNCERTAIN`.
* **Not authorisation either:** the store does not decide *who may approve what*; the host passes `reviewerId` and the quorum policy. Checking that a reviewer is entitled is the
  next layer (it needs the authenticated identity first).

## Schema (`src/coordinator/ddl.ts`; schema `authority_coordinator` by default, separate from the event journal)

| Table | Purpose | Key constraints |
|---|---|---|
| `runs` | one row per coordinated run: `state`, `version`, approval policy (`required_approvals` 1 or 2, `sensitivity`), `outcome`, `decided_fencing_epoch` | `CHECK` on states; `SENSITIVE ⇒ required_approvals = 2`; `DECIDED ⇔ decided_fencing_epoch IS NOT NULL`; outcome consistent with state |
| `decisions` | **append-only** log of every reviewer decision, applied or not: `kind` (APPROVE / REJECT / REVOKE), `reviewer_id`, `identity_assurance`, `applied`, `disposition`, `state_before/after` | `UNIQUE (run_id, decision_id)` (the idempotency key); no UPDATE/DELETE (privilege **and** trigger) |
| `claims` | the lease of the worker that owns an APPROVED run: `worker_id`, `fencing_epoch`, `lease_expires_at`, `released` | `PRIMARY KEY (run_id)`: one claim row per run; the epoch advances by exactly one per takeover |
| `outbox` | the event of the decision: deterministic `event_id`, `payload jsonb`, `status`, `attempts` | `UNIQUE (event_id)`, `UNIQUE (run_id)`: one decision event per run; payload immutable |

### State machine

```
PENDING ──requestApproval──► AWAITING_APPROVAL ──quorum──► APPROVED ──completeDecision (live claim, epoch)──► DECIDED  (+ outbox RUN_APPROVED_DECIDED)
   │                            │   ▲                         │  │
   │                            │   └── revocation drops ─────┘  │
   │                            │       below the quorum         │
   │                            └──── REJECT ──► REJECTED ◄──────┘ REJECT before DECIDED          (+ outbox RUN_REJECTED, same transaction)
   └── abort / (any non-terminal) ──► ABORTED
```
Terminal: `REJECTED`, `DECIDED`, `ABORTED`. The legal transitions are enforced **three times**: the store reads the row under `SELECT … FOR UPDATE` and writes with a conditional
`UPDATE … WHERE version = $read`; the `runs_guard` trigger re-checks the transition table, the version (+1 exactly), the quorum, the recorded refusal and the live claim; and the
`CHECK` constraints pin the shape of each state. A `CHECK` alone cannot express a transition — the trigger does.

## Approval policy (`src/coordinator/policy.ts`, pure and table-tested)

* **Quorum.** Host-configurable minimum per sensitivity (default 1 for `ORDINARY`, 2 for `SENSITIVE`); a request may ask for more, never less; fixed when approval is requested and immutable.
* **Distinct approvers.** A reviewer counts at most once (the latest applied APPROVE/REVOKE of each reviewer decides). A second approval by the same reviewer is **recorded and not
  applied** (`NOT_APPLIED:ALREADY_APPROVED`), so the log shows the attempt.
* **Refusal.** A REJECT is applied whenever the run is not yet decided — **even after a full quorum** — and moves it to `REJECTED` with its outbox event in the same transaction. A refusal
  that cannot be applied (approval not requested, run already DECIDED / REJECTED / ABORTED) is **recorded, returned with `lateRefusal: true`** and the reason in `disposition`:
  never silently ignored. An approval arriving after a refusal is recorded and not applied.
* **Revocation.** A reviewer withdraws only their own active approval; if that drops the run below its quorum it returns to `AWAITING_APPROVAL` and any worker's completion then fails.
* **Concurrent decisions** serialize on the run row; whatever the interleaving, every decision is in the log, exactly one refusal is the cause of `REJECTED`, and what follows it is not applied.

## Claims and fencing

* A worker claims an `APPROVED` run: epoch 1, or the previous epoch + 1 after expiry or release. A live lease of another worker is refused (`CLAIM_HELD`); the holder asking again gets the same claim
  (so a lost acknowledgement converges). `workerId` must be unique **per worker process**.
* Every sensitive write of a worker (`completeDecision`, `renewClaim`, `releaseClaim`) reads the claim **in the same transaction** and requires: current epoch, same worker, live lease
  (`STALE_FENCING` / `CLAIM_EXPIRED` otherwise). A worker that paused past its lease and wakes up is fenced out. The database repeats the check: a run cannot become `DECIDED` unless a *live,
  unreleased claim of the stated epoch* exists at that moment, and a live claim cannot be taken over.
* An expired lease cannot be renewed (someone may be taking it over); the worker claims again and gets a **new** epoch.
* Time is the database's `clock_timestamp()`; no worker clock matters.

## Outbox

`completeDecision` and the refusal path write the outbox row **in the same transaction** as the state change; a deferred constraint trigger re-checks at `COMMIT` that a run is
`DECIDED`/`REJECTED` if and only if its matching event exists. The event id is deterministic (`coordinator:v1:<runId>:<KIND>`) and the payload is derived from the run and the host's
`result` only (not from the worker), so a replay finds the same row; a replay with another result is `PAYLOAD_MISMATCH` and writes nothing. Delivery bookkeeping (`attempts`,
`DISPATCHED`) is the only part of an event that may change.

## SQL security

One schema, `REVOKE ALL … FROM PUBLIC`, two roles created by the operator and granted by `grantCoordinatorRoles`:
* **worker**: SELECT/INSERT/UPDATE on `runs` and `claims`; SELECT/INSERT on `decisions`; SELECT/INSERT on `outbox` plus UPDATE on `(status, attempts, dispatched_at)` only. No DELETE, no TRUNCATE, no DDL,
  no access to the event journal or any other schema.
* **reader**: SELECT only.
Migrations/installation run as the owner (`installCoordinatorSchema`). Trigger functions pin `search_path = ''`, all names are schema-qualified, and the schema name is validated before it is
ever interpolated. Privileges are tested against the server with real `LOGIN` roles, not doubles.

## Tests (all PostgreSQL 16, all in the `PostgreSQL 16` CI job, guard floor raised 154 → 218)

| File | What it pins |
|---|---|
| `policy.test.ts` (no DB) | the approval policy as an exhaustive pure table |
| `schemaGuards.test.ts` (15) | raw SQL as the worker/reader/owner: illegal transitions, version, quorum, silent rejection, live claim, takeover, append-only, pairing at COMMIT, TRUNCATE, **real privileges** |
| `transitions.test.ts` (15) | policy end to end, forbidden transitions, version control, idempotent retries, concurrent decisions |
| `fencing.test.ts` (11) | epochs, stale workers, expired/released claims, 12 concurrent claimers, concurrent renewals, renewal-vs-takeover races (30 rounds) |
| `outbox.test.ts` (8) | atomicity both ways (injected failures), deterministic id, replay payload, 20 concurrent completions |
| `commitLoss.test.ts` (7) | 4 operations × 6 loss points (before BEGIN … COMMIT answer lost): clean state, honest error, retry converges; a non-database failure after a write rolls back; errors classified by SQLSTATE |
| `processes.test.ts` (5) | real OS processes: 6 racing claimers, `SIGKILL` holding a lease, `SIGSTOP`/`SIGCONT` zombie fenced out, `SIGKILL` mid-transaction, 7 racing deciders |
| `isolation.test.ts` (3) | explicit READ COMMITTED on a REPEATABLE READ pool; module boundary (imports, nothing else mentions the module) |

Mutations (`scripts/coordinator-mutation-check.sh`, a CI step): 41 mutants over the store, the pure policy, the SQL and the grants; every one must be killed by `tests/coordinator`.
The pool of every test is capped at 4 connections (`docs/v1/PG_CONNECTION_BUDGET.md`).

## Known limits

* One run = one row lock: the coordinator is not designed for hot single-run contention beyond a handful of reviewers/workers per run (it is tested at 12–20 concurrent callers).
* The schema has no migration framework: `installCoordinatorSchema` refuses a schema of another version.
* Lease durations are the operator's responsibility; a worker that stalls longer than its lease loses the run to another worker (by design) and its late write is refused.
* `listPendingOutbox` is for a dispatcher process that does not exist yet; nothing consumes the outbox in this PR.
* A restore of the database from a backup can bring back an older epoch/state; the outbox consumer (later PR) must treat `event_id` as the idempotency key.
