# Pack for the independent review of D1 (PR #46, prototype, Draft)

D1 is **off by default** (`AUTHORITY_AUTHORIZE_SNAPSHOT=single`, PostgreSQL only) and stays a prototype until the owner decides otherwise. Background, proofs and measurements: `D1_SINGLE_SNAPSHOT.md`.
Reproduce: `npm ci`, PostgreSQL 16 via `TEST_DATABASE_URL`, then `AUTHORITY_AUTHORIZE_SNAPSHOT=single npx vitest run` and `scripts/d1-mutation-check.sh`.

## Where to attack, and what already exists
| question | claim | evidence | where it may break |
|---|---|---|---|
| **Freshness** | the decision uses a journal that includes everything committed before the lock was granted | explicit `READ COMMITTED` (`beginReadCommitted`); tests with a pool defaulting to REPEATABLE READ: an approval and a revocation committed while the call waits are seen; foreign holder makes the call wait | a writer that bypasses the lock (the primary key keeps it from corrupting a decision: the call fails); a pooler that rewrites `BEGIN` |
| **Refusals** | a refusal that needed no write now waits for the lock (before: lock-free, answered while the lock was held) | tested (`a refusal that needed no write used to be answered WITHOUT the lock…`); latency under mixed load measured (+27 % at 10,000 events, +45 % at 30,000; writer 4–11× faster) | read-only workloads behind a busy writer; an operator who relies on refusals being answered during writer stalls |
| **Clock** | the injected clock is read twice under the lock (once before) | tested: `sequential=1 single=2` reads between lock and COMMIT | a clock that blocks or calls into the SDK holds the lock and a connection |
| **Waits without timeout** | none is set by the code; a stuck holder blocks every call, refusals included | tested: with `lock_timeout=600` the call fails as `UNAVAILABLE` in about that time, writes nothing, the pool recovers | a deployment that sets no `lock_timeout` / `statement_timeout` on the role |
| **Pool exhaustion** | callers waiting for the lock keep their connection; a pool of 2 with 4 waiting calls starves a plain read on the same pool | tested | pool sized below the expected number of concurrent callers; code sharing the pool for unrelated reads |
| **Failures and rollbacks** | all-or-nothing: the request and the ticket are committed together or not at all; connection loss is not an uncaught exception | crash injected before and after every statement (sequential leaves a request without ticket in 18/30 cases, D1 in 0/18); a one-connection pool recovers; COMMIT acknowledgement lost (shared with #47: the write may have been committed) | any statement or code path not covered by the 9-statement matrix (guard / report flows are not in the crash matrix) |
| **Behaviour changes** | the request disappears after a pre-COMMIT failure; refusals take the lock; the pre-check never uses a stale snapshot | `D1_SINGLE_SNAPSHOT.md` §5 | audit tooling that relied on failed attempts leaving an `ACTION_REQUESTED` |
| **B1 × D1** | independent: D1 passes the same `state` to `issueCapability`, which calls `collectValidatedGrants` | six combinations (`historical` / `one-pass` / `shadow` × sequential / `single`): 1,448 tests each, all passing on PostgreSQL 16; 23 B1 and 8 D1 mutants killed on the combined tree | the quadratic fallback now runs under D1's lock **and** longer (one hostile late-activation event holds the lock for the fallback's duration unless the limits of B1 are set) |
| **Configuration** | `AUTHORITY_AUTHORIZE_SNAPSHOT` is validated strictly (unset, empty, `sequential`, `single`; anything else throws `AuthorityConfigError`) | `tests/sdk/d1Config.test.ts` (14 tests, no database) | the in-memory backend silently runs the sequential protocol under `single` (documented) |
| **Public types** | the prototype adds nothing to the public declarations; it lives behind `src/sdk/internal.ts` | `tests/sdk/publicTypeSurface.test.ts` + byte comparison of the built package's public `.d.ts` with `main` | `dist/` contains three new declaration files that the package `exports` do not reach |
| **I1–I32** | no engine rule, event or schema changes | whole suite in `single` mode; I32 index check (`ensureSchema`) kept before the transaction; the one-ticket-per-action tests pass in `single` | none identified; invariants are enforced by code D1 reuses unchanged |

## Questions for the reviewer
1. Is `SingleSnapshotAuthorization.run` the only place that opens the transaction and takes the lock for the single path? Can `body` ever read the journal again (it must not)?
2. `issueWithin` / `appendWithin` are the old bodies minus `BEGIN`/`COMMIT`: confirm that nothing in them depended on a commit between the two steps (e.g. the idempotency row and the event are still inserted before the same COMMIT).
3. `lastTrustedTimeMs` of the store advances even when the transaction is rolled back. Acceptable?
4. Should `single` ever become the default, or stay an opt-in for deployments that value one-read latency over lock-free refusals?

## Known limits
Prototype measured on one machine, one Node process, loopback PostgreSQL; the 100,000-event cells have n = 12; no crash matrix for refusals, replays or `guard()`; the benefit with a budget at 100,000 events (1.17 s) is close to, not below, one second.
