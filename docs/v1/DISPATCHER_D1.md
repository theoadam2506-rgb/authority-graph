# Durable dispatcher — D1: canonical JSON, identifiers, storage and transitions (Draft)

Scope of D1 (first of five PRs, see `DISPATCHER_DESIGN.md`): `src/dispatcher/` with canonical JSON, deterministic identifiers, the `authority_dispatcher` PostgreSQL schema, four minimal roles, the SECURITY DEFINER API and the transition table, the installer with its reference-derived audit, hostile-SQL tests, mutations and the CI guard.
**There is no loop, no worker, no call to Authority, no effect (not even a simulated one), no network.** The "steps" the SQL records are assertions made by the holder of the `worker` role: D1 tests them by playing that role by hand. Authority is reached in D2, only through its public SDK.
**Not ready for a real effect.** Coordinator approvals stay `HOST_ASSERTED`; nothing here authenticates a person; the limits of `COORDINATOR_STORAGE.md` (L1–L8) and of `DISPATCHER_DESIGN.md` section 10 all still apply.

## 1. Canonical JSON (`canonicalJson.ts`)

* **Two layers, named apart.** `jcsSerialize` is the RFC 8785 serializer (ECMAScript number formatting, UTF-16 code-unit key order, minimal string escapes). `canonicalize` is what the dispatcher uses: the **profile** first, then `jcsSerialize`.
* **The profile is Authority's, or narrower; it is NOT an equivalence with Authority.** It refuses what Authority's `canonicalizeToolArguments` refuses: `-0`, NaN, ±Infinity, integers outside the safe range (so `1e21` and `2^53` are refused, `0.5` and `1.5e-7` are accepted), nesting deeper than 64, circular references, `undefined`, functions, symbols, BigInt, class instances, sparse arrays, accessors, hidden or symbol-keyed properties.
* **Two NARROWINGS, both reported, both pinned by tests (Authority accepts what the dispatcher refuses):**
  1. **A lone surrogate** (in a string or a key): Authority accepts it and serializes it as the escape text `\ud800`, which RFC 8785 does not produce (not valid I-JSON).
  2. **Any property named `toJSON`, own or inherited, at any depth** (found by the cold review of #54): Authority's library falls back to `JSON.stringify` for an object with a non-null `toJSON`, in **insertion order, unsorted**: not RFC 8785, and **two equal objects get different texts and digests** depending on insertion order (an Authority defect, analysed in a separate PR, not changed here). The dispatcher refuses such an object, whatever the value of `toJSON`, and also when `toJSON` is only INHERITED (a polluted `Object.prototype` or `Array.prototype`: Authority's `toJSON != null` sees it, the first version of the profile did not).
* **What is and is not claimed.** For every value the dispatcher ACCEPTS, Authority produces the same text and digest (differential test: 20,000 generated values whose keys include `toJSON`, integer-like keys, `__proto__`, empty and astral keys, with insertion-order variations; plus 120,000 cases by the reviewer without `toJSON`). The converse does not hold (the two narrowings). **No claim of universal equivalence with Authority is made**: a text that the dispatcher refuses may be accepted by Authority, and Authority's own canonicalization is order-dependent for `toJSON` objects. No second convention is created, and Authority's behaviour is never copied where it is not RFC 8785.
* **Action texts.** `isCanonicalText(text)` is true only if the text, byte for byte, equals the canonical form of the value it denotes (so a different key order, whitespace, `1.0`, `1E3`, `A`, a duplicate key, a BOM, trailing data or an unsafe number is refused). The text is bounded to 64 KB **in UTF-8 bytes**.
* **Vectors.** RFC 8785 appendix B (bit pattern → text), the section 3.2.2 example and the section 3.2.3 key-order example, escaping vectors, rejection vectors, and the differential test against Authority.

## 2. Identifiers (`ids.ts`, recomputed in SQL)

```
actionId       = "disp1-"      + hex(sha256("authority-dispatcher:v1:action\0" + runId + "\0" + actionDigest + "\0" + generation))
idempotencyKey = "disp1-idem-" + hex(sha256("authority-dispatcher:v1:idem\0"   + eventId))
eventId        = "coordinator:v1:" + runId + ":RUN_APPROVED_DECIDED"
```
* **Domain separation**: different tags and different prefixes; no un-tagged hash; fields NUL-separated and none can contain a NUL (injective).
* **The idempotency key depends on the event id only**: identical across generations, so a re-authorization never gives a target that deduplicates a second effect.
* **The database never accepts an id from a caller**: `open_delivery` has no id parameter; `derive_action_id` / `derive_idempotency_key` recompute them, and table CHECK constraints plus a trigger refuse any other value, even to the owner. A test pins TypeScript and SQL to the same output (500 random tuples) and independent vectors (computed with Python's `hashlib`).

## 3. Storage (schema `authority_dispatcher`, same PostgreSQL as the coordinator)

Owner role dedicated, `NOLOGIN`, not superuser. Four roles, each its own pool; **all mutation through SECURITY DEFINER functions** (`search_path = ''`, types `pg_catalog`-qualified, EXECUTE revoked from PUBLIC, READ COMMITTED enforced). Tables carry no DML, TRUNCATE, REFERENCES, TRIGGER or sequence privilege for any application role; the claim token hash is not readable by anyone.

| Table | Content | Rules enforced by the database |
|---|---|---|
| `schema_info`, `config` | version; enforcement point id, journal window `W` | frozen (no update, delete, truncate) |
| `actions` | the registered action text per `(run, digest)` | **insert-only; the text must hash to exactly the digest** (CHECK and function); valid JSON object; ≤ 64 KB |
| `deliveries` | one row per coordinator decision event: state, generation, ids, claim, ticket | identity immutable; ids recomputed; guard trigger (transitions, claim discipline, generations, ticket); no delete/truncate |
| `steps` | **append-only, hash-chained** journal of INTENT / RESULT / OBSERVATION | gapless sequence, `prev_hash`, hash computed by the database, one INTENT and at most one RESULT per interaction and generation, a RESULT needs its INTENT |
| `generations` | operator decisions that created a new generation | append-only |
| `reconciliation_log` | OPEN / CLOSE entries with actor, reason, evidence | append-only |

| Role | May execute | Reads |
|---|---|---|
| `ingest` | `register_action` | tables (not the hash) |
| `worker` | `open_delivery`, `claim_delivery`, `renew_delivery_claim`, `release_delivery_claim`, `record_step`, `advance` | tables (not the hash) |
| `operator` | `close_delivery`, `bump_generation` | tables (not the hash) |
| `reader` | nothing | tables (not the hash) |

## 4. Allowed transitions (the single source is `TRANSITIONS` in `ddl.ts`; the SQL is generated from it and a test compares all 17 × 17 pairs)

| From | May go to |
|---|---|
| `NEW` | `VERIFIED`, `BLOCKED` |
| `VERIFIED` | `ATTEMPTED`, `BLOCKED`, `NEEDS_RECONCILIATION` |
| `ATTEMPTED` | `AUTHORIZED`, `AWAITING_AUTHORITY`, `BLOCKED`, `NEEDS_RECONCILIATION` |
| `AWAITING_AUTHORITY` | `AUTHORIZED`, `BLOCKED`, `NEEDS_RECONCILIATION` |
| `AUTHORIZED` | `REDEEMED`, `REDEEM_UNKNOWN`, `ATTEMPTED`, `BLOCKED`, `NEEDS_RECONCILIATION` |
| `REDEEM_UNKNOWN` | `REDEEMED`, `BLOCKED`, `NEEDS_RECONCILIATION` |
| `REDEEMED` | `EFFECT_STARTED`, `REDEEMED_BLOCKED`, `NEEDS_RECONCILIATION` |
| `REDEEMED_BLOCKED` | `NEEDS_RECONCILIATION`, `CLOSED_BY_OPERATOR` |
| `EFFECT_STARTED` | `EFFECT_CONFIRMED`, `EFFECT_REFUSED`, `EFFECT_UNCERTAIN` |
| `EFFECT_CONFIRMED` | `REPORTED` |
| `EFFECT_REFUSED` | `NEEDS_RECONCILIATION`, `CLOSED_BY_OPERATOR` |
| `EFFECT_UNCERTAIN` | `EFFECT_CONFIRMED`, `NEEDS_RECONCILIATION`, `CLOSED_BY_OPERATOR` |
| `REPORTED` | `DONE` |
| `BLOCKED` | `NEEDS_RECONCILIATION`, `CLOSED_BY_OPERATOR`, `VERIFIED` (only through `bump_generation`) |
| `NEEDS_RECONCILIATION` | `CLOSED_BY_OPERATOR`, `VERIFIED` (only through `bump_generation`) |
| `DONE`, `CLOSED_BY_OPERATOR` | (final) |

Deviation from the design text, to be validated: a ticket that expired unredeemed returns from `AUTHORIZED` to **`ATTEMPTED`** (the coordinator attempt already exists), not to `VERIFIED`, to ask Authority again for the same action id.

**Journal steps and the states in which a worker may write them.** Distinct semantic steps: an INTENT and a RESULT bracket every interaction with an outside system; an OBSERVATION records a read. **Attempts are numbered per (delivery, generation, kind), append-only**: unique on (delivery, generation, kind, attempt, phase); a new attempt needs the previous one closed by its RESULT (a retry of the write of an OPEN INTENT is the same step); at most 20 attempts per kind, and **exactly one for `REDEEM` and `EFFECT`** (a redemption and an effect are never attempted twice in a generation, whatever the outcome).

| Kind | Phases | States | Attempts | Meaning |
|---|---|---|---|---|
| `GATE` | OBSERVATION | `NEW`, `VERIFIED`, `ATTEMPTED`, `AWAITING_AUTHORITY`, `AUTHORIZED`, `REDEEM_UNKNOWN`, `REDEEMED`, `EFFECT_UNCERTAIN` | – | a read of the coordinator's dispatch gate |
| `OUTBOX_ATTEMPT` | INTENT, RESULT | `VERIFIED` | ≤ 20 | the coordinator's attempt record |
| `AUTHORIZE` | INTENT, RESULT | `ATTEMPTED`, `AWAITING_AUTHORITY` | ≤ 20 | Authority's `authorize` (REQUIRES_APPROVAL, UNAVAILABLE and expiry give new attempts) |
| `REDEEM` | INTENT, RESULT | `AUTHORIZED` | 1 | Authority's `redeem` |
| `JOURNAL_OBSERVATION` | OBSERVATION | `AUTHORIZED`, `REDEEM_UNKNOWN` | – | a read of Authority's journal (design 6.1) |
| `EFFECT` | INTENT, RESULT | `REDEEMED`, `EFFECT_STARTED` | 1 | the effect at the target |
| `EFFECT_LOOKUP` | INTENT, RESULT | `EFFECT_STARTED`, `EFFECT_UNCERTAIN` | ≤ 20 | a search for the effect at the target by idempotency key (it never repeats the effect); a `DEFINITE_OK` result **with a receipt** confirms it |
| `REPORT` | INTENT, RESULT | `EFFECT_CONFIRMED` | ≤ 20 | Authority's `report` |
| `UNCERTAINTY_REPORT` | INTENT, RESULT | `REDEEM_UNKNOWN`, `EFFECT_UNCERTAIN` | ≤ 20 | the coordinator's "mark uncertain" |
| `DISPATCH_MARK` | INTENT, RESULT | `REPORTED` | ≤ 20 | the coordinator's "mark dispatched" |

Deviations from `DISPATCHER_DESIGN.md`, to be validated: (a) an expired unredeemed ticket returns from `AUTHORIZED` to `ATTEMPTED` (the coordinator attempt exists), not to `VERIFIED`; (b) the design's single `OUTBOX_MARK` step is split into `UNCERTAINTY_REPORT` and `DISPATCH_MARK`, and `EFFECT_LOOKUP` is added, because one kind per (delivery, generation) made "uncertain, then delivered" impossible (cold review of #54).

## 5. SQL invariants (each has a test, and a mutant that must be killed)

1. **No substitution**: an action text is registered only if its sha-256 equals the approved digest; a delivery exists only for a registered `(run, digest)`; the event id is the decision event of the run.
2. **No forged identifier**: action id, idempotency key and generation are recomputed by the database; nothing is accepted from a caller.
3. **Fencing**: every worker function checks worker id, epoch, secret token (hashed server-side, never readable) and live lease, under a row lock, in READ COMMITTED; a stale holder is refused by every writer; a live claim cannot be taken over; the epoch advances by exactly one; a renewal never shortens a lease.
4. **Evidence**: a transition needs the **last unused step of the current generation** to be of the right kind, phase and outcome (an INTENT is not a result, UNKNOWN is not success, "absence not established" is not "redeemed"); a step justifies **one** transition.
5. **Four facts kept apart**: AUTHORIZED needs Authority's ticket for **this** action id at **this** enforcement point, complete and unexpired, **whose agent is the agent of the registered action and whose expiry and decision sequence are the ones stored with it**; REDEEMED needs a successful redemption or a journal observation that shows it; EFFECT_STARTED needs the effect INTENT; EFFECT_CONFIRMED needs a DEFINITE_OK result; DONE needs the coordinator mark.
6. **Journal**: gapless, hash-chained, append-only for everyone (owner included), hash computed by the database.
7. **Operator decisions**: closing and starting a generation need a delivery without a live claim, a note or reason, evidence, an actor id; they are written to append-only logs. **A new generation is refused (function AND guard trigger, so raw SQL as the owner cannot bypass it) while the journal of the current generation shows a successful redemption, an observation that presents it, or ANY step of an effect or of a search for it (`REDEMPTION_OR_EFFECT_ON_RECORD`), and it needs an observation that ESTABLISHES the absence (`NON_REDEMPTION_NOT_ESTABLISHED` otherwise)**: written AFTER the redemption intent, stating that the read was complete and continuous, carrying the time it was read (not in the future of the step, not before the redemption intent, and at least the journal window W after the expiry of the ticket the generation held). A mere absence of an event never creates a generation; `NEEDS_RECONCILIATION` keeps the delivery otherwise. These fields are assertions of the worker: the database checks their presence, order and timing, not that the read happened.
8. **Final states are final**; nothing leaves `DONE` or `CLOSED_BY_OPERATOR`.
9. **No worker acts in a state that waits for an operator**: no step, no transition (`OPERATOR_OWNED`), **no lease renewal** (function and trigger: a worker cannot keep a waiting delivery away from the operator); no worker closes a delivery or creates a generation; `REDEEMED_BLOCKED` ("no effect was started") is refused when any effect step is on record (function and trigger).
10. **Second layer**: the guard triggers re-check transitions, claim discipline, immutability and generations for raw SQL as the owner (all 544 (live claim or not) × (from, to) combinations of the 17 states are tested).

## 6. Tests of D1 (PostgreSQL 16, real roles)

`canonicalJson` (RFC vectors, rejection vectors including `toJSON` at any depth, text canonicality, differential against Authority over 20,000 values with `toJSON`, integer-like keys and insertion-order variations, the pinned Authority defect; no database), `ids` (independent vectors, domain separation, injectivity, validation, SQL = TypeScript), `sqlContract` (registry, deliveries and claims incl. concurrency, evidence, tickets, journal, operator decisions, generations, isolation levels), `transitions` (exhaustive table and guard), `attempts` (REQUIRES_APPROVAL then authorization, a new ticket after expiry, an uncertain effect found later, uncertain then delivered, repeated attempts after recoverable errors, no replay of a redemption or an effect, numbering enforced for the owner, REDEEMED_BLOCKED, renewals), `hostileRoles` (EXECUTE matrix, DML and DDL, claim token hash, escalation, walls around the coordinator, temp-table shadowing of 19 type names for three roles, search_path attack, injection and abuse across every parameter of every function, cross-family calls), `install` (reference-derived audit with 27 tampers, hostile pre-existing schema, pinned fingerprint, roles always required, static scan of function bodies, module boundary). Mutations: `scripts/dispatcher-mutation-check.sh` (CI step), every mutant killed; equivalent mutants, if any, are justified in the script.
The hostile tests found a real defect in the first draft: `pg_input_is_valid(text, 'jsonb')` resolves its type NAME through the session (temporary schema first), so a temporary table named `jsonb` made `register_action` refuse valid input. It is now `'pg_catalog.jsonb'`, and the static test refuses a bare type name passed as a string.

### Second cold review of the corrections (an AI agent, not an independent review): F1, F2, F3
* **F1 (medium)**: a worker could write a false `GATE {verdict: TICKET_EXPIRED}` while the ticket was still redeemable, go back to ATTEMPTED, and install a ticket that expires sooner; the window W of `generation_blockers` was then measured from the shorter expiry, and an operator bump could come while the first ticket could still be redeemed. Now the database decides: `advance` refuses AUTHORIZED -> ATTEMPTED while `ticket_expires_at` is in the future (`TICKET_STILL_VALID`), refuses a ticket that expires before the bound the generation already holds (`TICKET_EXPIRY_REGRESSED`), and the guard trigger repeats both rules for raw SQL as the owner. The expiry bound of a generation therefore only grows, and W is always counted from the latest expiry. Replayed: the reviewer's PoC now ends in `the ticket has not expired yet`.
* **F2 (low)**: `readAt` (and the ticket's `expiresAt`) is an ISO 8601 instant with an EXPLICIT zone (`Z` or an offset); `record_step` and `advance` refuse anything else, `generation_blockers` re-checks it (second layer), so the same journal gives the same answer in every session `TimeZone` and `DateStyle` (tested under five zones, three representations of the same instant).
* **F3 (low)**: `toJSON` is refused when it is inherited as well (prototype pollution), at any depth; the pollution tests restore the prototypes. Authority and PR #55 are untouched.

## 7. What D1 does not guarantee (residual risks, in addition to the coordinator's and the design's)

* **The database cannot check RFC 8785 canonical form** (only the digest): canonicality is enforced by the client library; two texts of the same value cannot both be approved, but a non-canonical text that was approved is stored as approved. D2 re-verifies canonicality before any use.
* **A step is an assertion** of the holder of the `worker` role; the database checks order, kind, outcome and evidence discipline, not that Authority or a target really answered so. A hostile worker holder can write a plausible chain. Detection is the job of D4 (reconciliation against Authority's journal and the target's receipts), and of Authority's own redemption (D2).
* **"Operator" is a role, not a person**; nothing authenticates the actor id.
* **A hostile worker can hold a delivery's row lock** by keeping a transaction open (bounded only by `idle_in_transaction_session_timeout`, which a role may raise); the COMMIT-time re-check pattern of the coordinator is best effort; fencing covers database writes only.
* **The audit covers what `describeSchema` reads** (a finite list, shared with the coordinator's, copied here rather than shared so that D1 stays isolated) and the deployment contract of `COORDINATOR_STORAGE.md`; table rows are not verified; a superuser bypasses everything; restores and failover can erase acknowledged state (the coordinator's durability note applies; the journal's hash chain detects truncation only if its head is kept elsewhere, which is D4).
* **Event squatting (documented limit, protection in D2)**: a holder of the `ingest` and `worker` roles can register ANY self-hashing text for a run and open its delivery first; the genuine `open_delivery` then answers `DELIVERY_MISMATCH` for good. The database does not compare the digest with the coordinator's run (both schemas are in one database, but D1 never reads the coordinator). D2 must check, through the coordinator's public API, that the digest and the event are the run's.
* **The audit needs the right to create a scratch schema** (or a pinned fingerprint); `max_prepared_transactions` must be 0.
* The journal window `W` of the design (section 6.1) is stored and audited but **unused in D1**.
