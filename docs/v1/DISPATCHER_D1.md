# Durable dispatcher — D1: canonical JSON, identifiers, storage and transitions (Draft)

Scope of D1 (first of five PRs, see `DISPATCHER_DESIGN.md`): `src/dispatcher/` with canonical JSON, deterministic identifiers, the `authority_dispatcher` PostgreSQL schema, four minimal roles, the SECURITY DEFINER API and the transition table, the installer with its reference-derived audit, hostile-SQL tests, mutations and the CI guard.
**There is no loop, no worker, no call to Authority, no effect (not even a simulated one), no network.** The "steps" the SQL records are assertions made by the holder of the `worker` role: D1 tests them by playing that role by hand. Authority is reached in D2, only through its public SDK.
**Not ready for a real effect.** Coordinator approvals stay `HOST_ASSERTED`; nothing here authenticates a person; the limits of `COORDINATOR_STORAGE.md` (L1–L8) and of `DISPATCHER_DESIGN.md` section 10 all still apply.

## 1. Canonical JSON (`canonicalJson.ts`)

* **Two layers, named apart.** `jcsSerialize` is the RFC 8785 serializer (ECMAScript number formatting, UTF-16 code-unit key order, minimal string escapes). `canonicalize` is what the dispatcher uses: the **profile** first, then `jcsSerialize`.
* **The profile is exactly Authority's, never wider.** It refuses what Authority's `canonicalizeToolArguments` refuses: `-0`, NaN, ±Infinity, integers outside the safe range (so `1e21` and `2^53` are refused, `0.5` and `1.5e-7` are accepted), nesting deeper than 64, circular references, `undefined`, functions, symbols, BigInt, class instances, sparse arrays, accessors, hidden or symbol-keyed properties.
* **Reported incompatibility (one, on invalid input only).** Authority **accepts a lone surrogate** and serializes it as the escape text `\ud800`, which RFC 8785 does not produce (a lone surrogate is not valid I-JSON). The dispatcher **refuses** it, in strings and in keys. For every valid input the two canonicalizations and digests are identical (5,000 generated values, pinned by a differential test); the dispatcher is narrower only here and **must keep refusing rather than copy Authority's output**. A test pins Authority's current behaviour: if it changes, the difference must be re-examined, not silently followed. No second convention is created.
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

**Journal steps and the states in which a worker may write them**

| Kind | Phases | States |
|---|---|---|
| `GATE` | OBSERVATION | `NEW`, `VERIFIED`, `ATTEMPTED`, `AWAITING_AUTHORITY`, `AUTHORIZED`, `REDEEM_UNKNOWN`, `REDEEMED`, `EFFECT_UNCERTAIN` |
| `OUTBOX_ATTEMPT` | INTENT, RESULT | `VERIFIED` |
| `AUTHORIZE` | INTENT, RESULT | `ATTEMPTED`, `AWAITING_AUTHORITY` |
| `REDEEM` | INTENT, RESULT | `AUTHORIZED` |
| `JOURNAL_OBSERVATION` | OBSERVATION | `AUTHORIZED`, `REDEEM_UNKNOWN` |
| `EFFECT` | INTENT, RESULT | `REDEEMED`, `EFFECT_STARTED`, `EFFECT_UNCERTAIN` |
| `REPORT` | INTENT, RESULT | `EFFECT_CONFIRMED` |
| `OUTBOX_MARK` | INTENT, RESULT | `REDEEM_UNKNOWN`, `EFFECT_UNCERTAIN`, `REPORTED` |

## 5. SQL invariants (each has a test, and a mutant that must be killed)

1. **No substitution**: an action text is registered only if its sha-256 equals the approved digest; a delivery exists only for a registered `(run, digest)`; the event id is the decision event of the run.
2. **No forged identifier**: action id, idempotency key and generation are recomputed by the database; nothing is accepted from a caller.
3. **Fencing**: every worker function checks worker id, epoch, secret token (hashed server-side, never readable) and live lease, under a row lock, in READ COMMITTED; a stale holder is refused by every writer; a live claim cannot be taken over; the epoch advances by exactly one; a renewal never shortens a lease.
4. **Evidence**: a transition needs the **last unused step of the current generation** to be of the right kind, phase and outcome (an INTENT is not a result, UNKNOWN is not success, "absence not established" is not "redeemed"); a step justifies **one** transition.
5. **Four facts kept apart**: AUTHORIZED needs Authority's ticket for **this** action id at **this** enforcement point, complete and unexpired; REDEEMED needs a successful redemption or a journal observation that shows it; EFFECT_STARTED needs the effect INTENT; EFFECT_CONFIRMED needs a DEFINITE_OK result; DONE needs the coordinator mark.
6. **Journal**: gapless, hash-chained, append-only for everyone (owner included), hash computed by the database.
7. **Operator decisions**: closing and starting a generation need a delivery without a live claim, a note or reason, evidence, an actor id; they are written to append-only logs. **A new generation requires an ESTABLISHED absence of redemption on record for the current generation and an operator decision**; a mere absence of an event never creates one; `NEEDS_RECONCILIATION` keeps the delivery otherwise.
8. **Final states are final**; nothing leaves `DONE` or `CLOSED_BY_OPERATOR`.
9. **No worker acts in a state that waits for an operator**; no worker closes a delivery or creates a generation.
10. **Second layer**: the guard triggers re-check transitions, claim discipline, immutability and generations for raw SQL as the owner (all 544 (live claim or not) × (from, to) combinations of the 17 states are tested).

## 6. Tests of D1 (PostgreSQL 16, real roles)

`canonicalJson` (RFC vectors, rejection vectors, text canonicality, differential against Authority; no database), `ids` (independent vectors, domain separation, injectivity, validation, SQL = TypeScript), `sqlContract` (registry, deliveries and claims incl. concurrency, evidence, tickets, journal, operator decisions, generations, isolation levels), `transitions` (exhaustive table and guard), `hostileRoles` (EXECUTE matrix, DML and DDL, claim token hash, escalation, walls around the coordinator, temp-table shadowing of 19 type names for three roles, search_path attack, injection and abuse across every parameter of every function, cross-family calls), `install` (reference-derived audit with 27 tampers, hostile pre-existing schema, pinned fingerprint, roles always required, static scan of function bodies, module boundary). Mutations: `scripts/dispatcher-mutation-check.sh` (CI step), every mutant killed; equivalent mutants, if any, are justified in the script.
The hostile tests found a real defect in the first draft: `pg_input_is_valid(text, 'jsonb')` resolves its type NAME through the session (temporary schema first), so a temporary table named `jsonb` made `register_action` refuse valid input. It is now `'pg_catalog.jsonb'`, and the static test refuses a bare type name passed as a string.

## 7. What D1 does not guarantee (residual risks, in addition to the coordinator's and the design's)

* **The database cannot check RFC 8785 canonical form** (only the digest): canonicality is enforced by the client library; two texts of the same value cannot both be approved, but a non-canonical text that was approved is stored as approved. D2 re-verifies canonicality before any use.
* **A step is an assertion** of the holder of the `worker` role; the database checks order, kind, outcome and evidence discipline, not that Authority or a target really answered so. A hostile worker holder can write a plausible chain. Detection is the job of D4 (reconciliation against Authority's journal and the target's receipts), and of Authority's own redemption (D2).
* **"Operator" is a role, not a person**; nothing authenticates the actor id.
* **A hostile worker can hold a delivery's row lock** by keeping a transaction open (bounded only by `idle_in_transaction_session_timeout`, which a role may raise); the COMMIT-time re-check pattern of the coordinator is best effort; fencing covers database writes only.
* **The audit covers what `describeSchema` reads** (a finite list, shared with the coordinator's, copied here rather than shared so that D1 stays isolated) and the deployment contract of `COORDINATOR_STORAGE.md`; table rows are not verified; a superuser bypasses everything; restores and failover can erase acknowledged state (the coordinator's durability note applies; the journal's hash chain detects truncation only if its head is kept elsewhere, which is D4).
* **The audit needs the right to create a scratch schema** (or a pinned fingerprint); `max_prepared_transactions` must be 0.
* The journal window `W` of the design (section 6.1) is stored and audited but **unused in D1**.
