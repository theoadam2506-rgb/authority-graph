# Durable dispatcher to Authority — design (Draft, no implementation)

Status: **design, decisions validated by the owner (section 11), nothing implemented.** Module to come: `src/dispatcher/`, independent of `src/coordinator/` internals and of the SPEC. No real provider, no deployment, no npm publication.
Owner decisions applied: independent module; delivery storage in a **distinct PostgreSQL schema**; minimal SQL roles; Authority reached **only through its public SDK** (`authorize`, `redeem`, `report`); no change to the SPEC or the public API without the owner's agreement.

## 0. What the dispatcher is, and is not

* The coordinator (#51) records that *identities asserted by the host* approved a run and that a worker holding a claim recorded a decision (`RUN_APPROVED_DECIDED`). **That is a precondition, never an authorization.** HOST_ASSERTED identities stay unauthenticated (no OIDC yet).
* An effect may start only if BOTH hold: (a) the coordinator says the run is DECIDED/APPROVED, uncontested, for exactly this action digest; (b) **Authority independently issued a ticket for a deterministic action and this dispatcher redeemed it**. Neither alone is sufficient. The coordinator's approvals are never forwarded to Authority as approvals (that would let the coordinator authorize by itself): Authority's delegations and approvals come from Authority's own journal, recorded by its own principals.
* A **redeemed ticket proves nothing about the external effect**. Four facts are kept apart, each with its own persisted state and its own evidence: *authorized* (ticket issued), *redeemed* (ticket consumed), *effect attempted* (intent persisted, call started), *effect confirmed* (the target's receipt, looked up by idempotency key).
* **Not ready for a real effect.** Everything below runs against a *simulated* supplier-order target (decision D-4). Races that cannot be removed without the target's cooperation are listed in §10 and must be restated in the code's documentation.

## 1. Trust and data flow

```
 coordinator DB (schema authority_coordinator)          dispatcher DB (schema authority_dispatcher)         Authority (SDK, own backend)        target (simulated)
 outbox event, run, latch  ──read/attempt/mark──►  deliveries + steps (write-ahead intents)  ──authorize/redeem/report──►  ticket, journal   ──execute(idemKey, epoch)──►  receipt
```
Three or four stores, **no distributed transaction**. Every cross-system step is therefore *intent first, call second, result third*, each in its own committed transaction, with deterministic identifiers so that any step can be re-observed from the external system's own records (§6).

Same PostgreSQL *database* as the coordinator is allowed (decision D-1: one database, separate schemas, minimal roles, transactional outbox); the dispatcher schema is **owned by its own owner role** and the dispatcher application roles hold **no privilege on the coordinator schema except the coordinator's own `dispatcher`/`reader` families** (obtained through the coordinator's public store API, never raw SQL on its tables). The dispatcher never holds the coordinator's `operator` role.

## 2. Deterministic identifiers and canonical JSON

* **Action envelope.** The approved action is a text whose sha-256 is the digest fixed at `request_approval`. The dispatcher accepts only a text that (1) hashes to `event.actionDigest`, (2) parses as strict JSON, (3) **is already in RFC 8785 (JCS) canonical form** (`canonical(parse(text)) === text`), (4) has the shape `{ "v": 1, "agentId", "delegationId", "capability": {"resource","action"}, "amount"?: {"value","currency"}, "recipient"?, "args"? }`. Anything else ⇒ `BLOCKED(ACTION_NOT_CANONICAL | ACTION_SHAPE)`; no normalization, no best effort.
* **Where the text comes from.** The coordinator stores only the digest. The text is submitted to a dispatcher-schema registry (`register_action(run_id, text)`, callable by the `ingest` role) and **accepted only if its sha-256 equals the digest of the approved run read from the coordinator**; the submitter is untrusted, collision resistance is the check. (Alternative needing a coordinator change: carry the text in the outbox payload. Not proposed now.)
* **actionId** `= "disp1-" + hex(sha256("authority-dispatcher:v1:action\0" + runId + "\0" + actionDigest + "\0" + generation))` (64 hex characters after the prefix). `generation` starts at 1. Authority allows **one ticket per action, definitively** (an expired or redeemed ticket does not free the action), so a new ticket needs a new action id: the generation is bumped **only by an audited operator decision, and only after the journal shows that the previous ticket was never redeemed** (§7). It is never bumped automatically.
* **idempotencyKey** `= "disp1-idem-" + hex(sha256("authority-dispatcher:v1:idem\0" + eventId))`: **per outbox event, independent of the generation**, so a re-authorization under a new generation can never produce a second effect at a target that deduplicates.
* **Canonical JSON test vectors** (committed with the first implementation PR): the RFC 8785 examples (property ordering by UTF-16 code units, number serialization incl. `-0`, `1e21`, `0.000001`, large exponents, string escapes, surrogate pairs, Unicode normalization *not* applied), plus rejection vectors (NaN, Infinity, undefined, BigInt, duplicate keys at parse, lone surrogates, non-canonical whitespace or key order, `1.0`, `+1`, leading zeros). A **differential test** (test code only) compares the dispatcher's canonicalizer with Authority's own `canonicalizeToolArguments`/`argumentsDigest` on a generated corpus: the dispatcher's digest of `args` must equal the one Authority binds into its ticket; any difference is a build failure.

## 3. Verification before any step (all must hold, otherwise `BLOCKED(reason)`, never "best effort")

1. The event exists in the coordinator, `kind = RUN_APPROVED_DECIDED`, id `coordinator:v1:<run>:RUN_APPROVED_DECIDED`, payload `approversAssurance = HOST_ASSERTED` understood (recorded in the delivery row, never presented as authenticated).
2. The run, re-read now, is `DECIDED`, `outcome = APPROVED`, same `actionDigest` and `decided_fencing_epoch` as the event; `dispatchGate` is not blocked (no late refusal, no late revocation).
3. The registered action text matches the digest and the envelope rules of §2; `agentId`/`delegationId` in the envelope equal what will be sent to `authorize`.
4. For the ticket (after `authorize`): `ticket.actionId` equals the derived action id; `ticket.agentId` equals the envelope's agent; `ticket.enforcementPointId` equals this dispatcher's configured enforcement point; `ticket.expiresAt` is in the future by the injected trusted clock with a margin; `ticket.decisionSequence` is stored. Any mismatch ⇒ the ticket is **not used**; it is recorded as `AUTHORIZED_MISMATCH` for the operator.
5. `redeem(ticket, observed)` is called with `observed` **rebuilt from the registered action text**, so Authority itself refuses any difference between what was authorized and what is about to be done (its own fingerprint binding), independently of this module's checks.

## 4. State machine of a delivery (dispatcher schema)

```
NEW ─claim─► VERIFIED ─attempt recorded (coordinator)─► ATTEMPTED ─authorize ok─► AUTHORIZED ─redeem ok─► REDEEMED ─effect intent persisted─► EFFECT_STARTED
                                                                                                             │ receipt            │ definite refusal by target         │ no answer / crash
                                                                                                             ▼                    ▼                                    ▼
                                                                                                    EFFECT_CONFIRMED       EFFECT_REFUSED                        EFFECT_UNCERTAIN
 EFFECT_CONFIRMED ─report ok─► REPORTED ─coordinator markDispatched─► DONE            (REPORTED may be retried; its failure never hides the effect)
 BLOCKED(reason)            : terminal-until-operator, set at any step before EFFECT_STARTED when a check of §3 fails or Authority answers DENIED/UNKNOWN/REQUIRES_APPROVAL
 AWAITING_AUTHORITY         : Authority said REQUIRES_APPROVAL: nothing consumed; polled again later with the SAME action id (no effect, no failure)
 REDEEM_UNKNOWN             : redeem answered UNKNOWN_OUTCOME / UNAVAILABLE after intent: never retried blindly (§6)
 NEEDS_RECONCILIATION       : any state whose external outcome cannot be established from our own records
 CLOSED_BY_OPERATOR         : audited closure with evidence, never automatic
```
Each state has **one writer function** in SQL (SECURITY DEFINER), refuses any transition not in the table, and checks the caller's claim (§5). The coordinator's own delivery status (`PENDING → UNCERTAIN/DISPATCHED/CANCELLED`) is driven in lockstep: `recordOutboxAttempt` is called **before** `authorize` (so a contested decision is refused an attempt by the database and the cancellation path stays honest: CANCELLED only while no attempt exists), `markOutboxDispatched` only after `EFFECT_CONFIRMED`, `markOutboxUncertain` as soon as the delivery becomes `EFFECT_UNCERTAIN`/`REDEEM_UNKNOWN`. The dispatcher **never** calls `cancelOutboxEvent` after an attempt and never closes an UNCERTAIN event (operator-only in the coordinator).

## 5. Storage plan (schema `authority_dispatcher`)

Owner role `NOLOGIN`, non-superuser; all mutation through SECURITY DEFINER functions with `search_path = ''`, `pg_catalog`-qualified types, EXECUTE revoked from PUBLIC (the lessons of #51, including the static check that no function body names a built-in type unqualified). The audit follows the same reference-derived pattern as the coordinator's (reference derived from the build, roles always required) and the deployment contract of `COORDINATOR_STORAGE.md`.

| Table | Purpose |
|---|---|
| `schema_info`, `config` | version, enforcement point id, ticket-expiry margin, limits (frozen) |
| `actions` | `run_id`, `action_digest`, `text` (≤ 64 KB), unique `(run_id, action_digest)`; insert-only; the digest is recomputed in the function |
| `deliveries` | one row per coordinator `event_id` (PK): `run_id`, `action_digest`, `generation`, `action_id` (UNIQUE, recomputed in SQL), `idempotency_key` (recomputed), `state`, `version`, claim columns (`worker_id`, `claim_token_hash`, `fencing_epoch`, `lease_expires_at`), `ticket` (jsonb, the plain value returned by `authorize`), `decision_sequence`, `coordinator_epoch_seen`, `block_reason`, timestamps from the server clock |
| `steps` | **append-only, hash-chained** journal: `(event_id, seq, kind, phase INTENT\|RESULT, outcome, detail, prev_hash, hash)`; kinds: `GATE`, `OUTBOX_ATTEMPT`, `AUTHORIZE`, `REDEEM`, `EFFECT`, `REPORT`, `OUTBOX_MARK`; a RESULT must reference its INTENT; UPDATE/DELETE/TRUNCATE refused |
| `reconciliations` | open and closed cases (divergence, evidence, who closed, how) — append-only status history, operator closures audited |

Roles (each its own pool): `ingest` (register_action), `worker` (claim, step writers, state transitions), `operator` (close/bump generation/resolve with evidence), `reader`. The worker role has **no** DML on tables, no sequence, and no access to the coordinator schema other than through the coordinator's store pools passed in by the host.

**Claim and fencing** (same pattern as the coordinator): `claim_next` picks a delivery with `FOR UPDATE SKIP LOCKED`, sets `(worker_id, secret token hashed server-side, epoch+1, bounded lease)`; **every step writer re-reads and locks the delivery row and checks worker, token hash, epoch and live lease in the same transaction**; READ COMMITTED enforced; the same documented limits apply (a hostile worker defeats the COMMIT-time recheck; fencing covers database writes only). The **external call is fenced by cooperation**: the effect request carries the fencing epoch and the idempotency key and the simulated target rejects an older epoch (§10).

## 6. Transaction protocol and failure handling (no blind replay)

Every external interaction is bracketed:

1. **INTENT** — in the dispatcher DB, one committed transaction: `step_intent(delivery, kind, deterministic step id)`. The step id is deterministic `(event_id, kind, generation)`; a retry of the intent write is idempotent. **If the outcome of this write is unknown (`COMMIT_UNCERTAIN`) the external call is NOT made**: the write is retried (idempotent) until its state is known.
2. **CALL** — authorize / redeem / effect / report / coordinator transition, with deterministic arguments.
3. **RESULT** — one committed transaction: `step_result(...)` with the outcome class (`DEFINITE_OK`, `DEFINITE_REFUSED`, `UNKNOWN`).

Crash or unknown answer between 1 and 3 leaves an INTENT without RESULT ⇒ the delivery becomes `NEEDS_RECONCILIATION` and **nothing is repeated automatically**. Observation rules, per step (what lets the dispatcher *learn* the truth without repeating):

| Step | Unknown answer / crash after INTENT | How the truth is established |
|---|---|---|
| coordinator `recordOutboxAttempt` | `COMMIT_UNCERTAIN` | re-read the outbox row (`attempts`); the call is retry-safe by design (a retry may count twice: acceptable, documented) |
| `authorize` | `UNAVAILABLE` or crash | `authorize` is idempotent per action id in Authority (same key returns the same ticket): safe to repeat |
| `redeem` | `UNKNOWN_OUTCOME` / crash | **never repeated blindly**; read Authority's journal read-only (public `events()`, §6.1) for `CAPABILITY_REDEEMED` on this ticket. A redemption event found ⇒ `REDEEMED` but effect **not** started. **No event found proves nothing by itself**: unless every condition of §6.1 holds, the delivery stays `NEEDS_RECONCILIATION` and nothing is retried; never an effect without a *confirmed* redemption |
| effect | no answer / crash after `EFFECT_STARTED` | `lookup(idempotencyKey)` on the target: receipt ⇒ `EFFECT_CONFIRMED`; "unknown key" ⇒ still `EFFECT_UNCERTAIN` (the request may be in flight) until the target's own retention rule says it cannot arrive; the operator closes with evidence |
| `report` | any | `report` is idempotent (`ALREADY_REPORTED`); failing to record never hides the effect |
| coordinator `markOutboxDispatched` | `COMMIT_UNCERTAIN` | replay is idempotent |

`UNKNOWN_OUTCOME` from Authority and `COMMIT_UNCERTAIN` from the coordinator are **never** mapped to "not done". An `EFFECT_REFUSED` (definite refusal by the simulated target, e.g. a stale epoch) is the only path to a delivery that is known not to have produced an effect, and even then the coordinator event is **not** cancelled (an attempt exists): it goes through the operator's audited closure.

### 6.1 Reading Authority's journal (`events()`): what an observation can and cannot prove

`events()` is the only way, through the public SDK, to learn whether a ticket was redeemed. It is read-only and the dispatcher uses no other method for this and no table of Authority. **A positive observation is evidence; an absence is not.** A redemption may be in flight (a paused connection, a transaction that has not committed yet) when the read happens. The rules:

* **Presence**: a `CAPABILITY_REDEEMED` event whose `capability_id` and `action_id` equal the stored ticket's and whose `decision_sequence` equals the stored one proves the redemption (any other content, or a second redemption of the same ticket, opens a reconciliation case).
* **Freshness**: the read must **start after** the INTENT of the step under examination was committed and, for an absence, **after** the ticket's expiry plus a margin `W`. `W` must exceed the longest time a redemption transaction can stay open in Authority's backend (its statement, lock and idle-in-transaction timeouts); `W` is configuration, **its default is deliberately large and an unknown value blocks the conclusion**. Before `now ≥ expiresAt + W` (trusted clock) an absence is "not yet known".
* **Completeness**: the read must return the whole journal up to its last sequence, from the primary of Authority's store (never a replica or a cache), and two reads separated by at least one second must agree on the last sequence and on the events they share. A truncated, paginated-and-incomplete, or erroring read is an unknown, not an empty journal.
* **Continuity**: the event sequence numbers must be exactly contiguous from the first one; a gap, a duplicate, a decrease against the highest sequence this dispatcher ever stored (a restore or a rollback), or an event the dispatcher already saw that disappeared, is an integrity alarm: **every open delivery that depends on that journal goes to `NEEDS_RECONCILIATION`** and nothing is concluded from it.
* **Conclusion**: only when presence is established, or when an absence satisfies freshness, completeness and continuity together, is a delivery moved forward by the dispatcher itself, and even then **never to a new generation** (§7). Anything else: block, open a reconciliation case, wait for the operator. The reading is recorded in `steps` (the highest sequence, the number of events, the time and the verdict), so the operator sees what was and was not established.

## 7. Late refusals, revocations, ticket expiry

* The gate is read **three times**: before the coordinator attempt, before `redeem`, and after `redeem` immediately before the effect intent. A block before `redeem` costs nothing. A block after `redeem` means a consumed ticket without effect: state `REDEEMED_BLOCKED` (an open reconciliation case, no effect). The residual window between the third read and the target's execution is §10.
* A refusal/revocation arriving **after** `EFFECT_STARTED` can no longer prevent anything: it opens a reconciliation case (`LATE_SIGNAL_AFTER_EFFECT`) and is never "applied".
* * Ticket expiry (default 10 min): a delivery that is still `AUTHORIZED` (not redeemed) when the ticket expires returns to `VERIFIED` and calls `authorize` again for the **same** action id (idempotent; Authority decides whether the same ticket may still be used or the action is exhausted). If Authority will not re-issue, the delivery is `BLOCKED(TICKET_EXHAUSTED)`.
* **Generation**: a new generation (a new action id, hence a new ticket) is created **only by an authorized operator, through a dedicated operator-role function, with an audited decision that records who, when, why and the evidence read (§6.1)**. The dispatcher **never** bumps it on its own and **never on the mere absence of a redemption event**. If non-redemption cannot be established reliably (§6.1), the delivery stays in `NEEDS_RECONCILIATION`; even when it is established, the bump is the operator's decision, not a consequence. The `idempotencyKey` of the effect is **identical across generations** (it derives from the event id only), so a re-authorization can never produce a second effect at a target that deduplicates; a target that does not deduplicate makes the bump unsafe, and the operator's audit must say so.

## 8. Multi-process, crash and restore

* Several dispatcher processes may run: `claim_next` skips locked rows, steps are fenced, leases expire, an heir resumes from the persisted state and *only* from it (INTENT without RESULT ⇒ reconciliation, not repetition).
* Crash points are enumerated and killed with `SIGKILL` in tests (one per arrow of §4 and per INTENT/RESULT boundary).
* **Restore** of the dispatcher DB, the coordinator DB or Authority's backend may bring back an older state (stale epochs, missing steps, attempts that "never happened"). Detection rests on **external truth that a restore cannot rewrite**: the target's receipts (by idempotency key) and Authority's journal. A periodic and on-demand `reconcile` job compares the three records for every delivery and opens a case for any divergence (attempt without trace, effect without attempt, event PENDING in the coordinator but CONFIRMED at the target, ticket redeemed in Authority but no `REDEEM` step). The `steps` hash chain detects truncation inside the dispatcher's own database only if the chain head was kept elsewhere: the head is therefore also written to the target's simulated ledger and to the operator's report (a documented, limited protection, not a guarantee).
* No automatic closure of any divergence. The operator closes with evidence; closures are append-only and visible.

## 9. Tests (written before the code, per phase)

* **Unit/vectors**: canonical JSON vectors and rejection vectors; differential test against Authority's canonicalizer; derivation vectors for `actionId`/`idempotencyKey` (stable across runs, distinct per run/digest/generation).
* **Adversarial end-to-end** (PostgreSQL 16, real roles, several OS processes): forged outbox event; event for another run/digest; text whose digest differs; non-canonical text; ticket for another action/agent/enforcement point/expired; replay of a ticket; coordinator approvals present but Authority without delegation (must never run); Authority approval present but coordinator contested (must never run); late refusal between gate and redeem, between redeem and effect, after effect; `UNKNOWN_OUTCOME` from `redeem` (no effect, never retried blindly); `COMMIT_UNCERTAIN` on every dispatcher write (an intent write of unknown outcome blocks the call); two dispatchers racing on one event; stale dispatcher after lease takeover; `SIGKILL` at every crash point; restore of each database to an earlier snapshot; target that loses the acknowledgement, duplicates the request, or reorders epochs.
* **Mutations** (script like the coordinator's, run in CI, every mutant killed): removal of each check of §3, of each fencing check, of the intent-before-call ordering, of the "unknown never means not done" mappings, of the gate reads, of the canonical-form check, of the digest recomputation, of the append-only/hash-chain triggers.
* **Static**: no module outside `src/dispatcher/` imports it; `src/dispatcher/` imports Authority only through the public SDK entry point (build check on import paths), the coordinator only through its store API; no `fetch`/network API; no real provider dependency.

## 10. Races and limits that cannot be removed in this component (to be repeated in the code's documentation)

1. **Check-then-act**: between the last gate read and the target's execution a refusal may arrive; only a target that checks a condition atomically with the effect (a compare-and-set on the run's epoch/status, or an idempotent and reversible operation) closes it. The simulated target implements the epoch compare-and-set to demonstrate it; a real one must cooperate.
2. **Effect already engaged**: no recall. A refusal after `EFFECT_STARTED` is a reconciliation case.
3. **A paused dispatcher** fenced out in the database may still hold an in-flight request: only the target's epoch/idempotency check prevents a duplicate.
4. **Redeemed ≠ executed**; `report` is an assertion by the enforcement point; the target's receipt is the only evidence of an effect, and it is only as good as the target.
5. **Identity**: reviewers' identities in the coordinator remain `HOST_ASSERTED`; Authority's `agentId`/`delegationId` are asserted by the caller of `authorize`. Real effects need OIDC and a decision on who may record approvals in Authority.
6. **Restores and failover** can erase acknowledged state in any of the stores (see the deployment contract); detection relies on external truth and operator reconciliation.
7. **Trusted clock**: ticket expiry uses the injected clock; the database clock is used for leases.
8. The coordinator's limits L1–L8 still apply in full.

## 11. Decisions (validated by the owner)

1. **Authority's journal**: read-only `Authority.events()` through the public SDK is allowed; no other method for reading, no access to Authority's internal tables. Its observations are bounded by §6.1 (freshness, completeness, continuity; an absence is never a proof of non-redemption; uncertainty blocks and opens a reconciliation).
2. **Action text**: an independent registry in the dispatcher schema. The text must be canonical (RFC 8785), its digest must equal exactly the approved one, and no substitution of the action or its arguments is possible (verification of §3, redemption with an `observed` call rebuilt from the registered text). RFC 8785 vectors, domain separation of every derived identifier, and differential tests against Authority's canonicalizer are part of D1.
3. **Generation**: incremented only by an authorized operator with an audited decision, never on an absence of event; the delivery stays in `NEEDS_RECONCILIATION` when non-redemption is not established; the effect's `idempotencyKey` is identical across generations (§7).
4. **Authority approvals**: the dispatcher **never creates an Authority approval or delegation** and never converts a coordinator approval (HOST_ASSERTED) into one. Tests may pre-configure independent authorizations through fixture principals; an insufficient or inconsistent authorization is a refusal, never a bypass (`REQUIRES_APPROVAL` leaves the delivery waiting, `DENIED`/`UNKNOWN` block it).
5. **PostgreSQL**: the same instance (and database) as the coordinator, schema `authority_dispatcher` separate, a dedicated NOLOGIN owner, roles `ingest`, `worker`, `operator`, `reader` with minimal privileges, all writes through `SECURITY DEFINER` functions, hostile-role SQL tests.
6. **Sequence**: five successive Draft PRs, never simultaneous, each validated before the next: **D1** canonical JSON, deterministic identifiers, schema and roles; **D2** state machine, Authority integration through the SDK, simulated target; **D3** multi-process concurrency, real crashes, fencing and recovery; **D4** reconciliation, uncertain COMMITs, restores; **D5** end-to-end adversarial tests, mutations, final documentation.

## 12. D1: scope, deliverables and test plan (no code before the verified merge of the coordinator fixes)

**Scope**: canonical JSON and its vectors; deterministic identifiers; the `authority_dispatcher` schema (tables of §5, without any loop, worker or Authority call); roles and privileges; the transitions of §4 as SQL functions and triggers; hostile SQL tests; documented residual risks. No Authority integration, no effect, no network, no change to the public API or the SPEC.

**Deliverables**: `src/dispatcher/canonicalJson.ts`, `ids.ts` (derivations), `ddl.ts` (schema, grants, the table of allowed transitions), `install.ts` (installer and reference-derived audit with the roles always required, following the coordinator's), `index.ts`; tests; a mutation script wired in CI; documentation of residual risks.

**Tests of D1**:
* RFC 8785 vectors (ordering, numbers, escapes, surrogates), rejection vectors, round-trip property tests, differential test against Authority's `canonicalizeToolArguments`/`argumentsDigest` (test code only).
* Identifier vectors: stability, domain separation (an action id never equals an idempotency key or another domain's hash for the same inputs), distinctness per run/digest/generation, injectivity of the encoding (no ambiguity from separators), length and character set accepted by Authority.
* SQL: every transition of §4 allowed and every other refused (exhaustive matrix), version/epoch/claim checks, append-only and hash-chain triggers, recomputation of `action_id` and `idempotency_key` in the database (a forged value is refused), digest check of `register_action`, size limits, strict identifiers, READ COMMITTED enforced, isolation levels refused.
* Hostile roles: each role family can execute exactly its functions and nothing else; no DML, DDL, TRUNCATE, sequence or internal-helper access; no access to the coordinator schema through this module's roles; temp-table shadowing of every built-in type name (with the static scan of function bodies); `search_path` and injection attempts; pass-the-hash of claim tokens; `SET CONSTRAINTS`, `session_replication_role`, role-membership and default-privilege tricks; the audit detects each tamper (reference derived from the build, roles required).
* Mutations: every check above has a mutant; all must be killed; equivalent mutants justified in writing.
* CI: the dispatcher suites in the PostgreSQL job and in the guard's list, connection ceiling respected, `src/dispatcher/` imported by nothing else, no import of Authority internals.

**Residual risks to document in D1**: the same as §10 plus the schema-level ones of the coordinator (hostile worker holding locks, restore erasing acknowledged state, superuser bypass, audit coverage limited to what it reads, rows not verified by the audit).
