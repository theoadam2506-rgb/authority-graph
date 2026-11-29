# PostgreSQL test connection budget

The PostgreSQL test files run **in parallel against one server** (default `max_connections = 100`; the `services:` PostgreSQL of the CI job cannot be started with another value). "sorry, too many clients already" is the
failure that connection exhaustion produces, and it is a **harness** failure, not a concurrency defect (see `PG_UNSTABLE_TESTS.md`). This document is the rule that keeps the suite far from that limit, and the gate that makes the margin visible.

## The rule
1. **A pool created by a test has at most `TEST_POOL_MAX = 4` connections** (`tests/storage/pgTestSchema.ts`). `isolatedSchema` pools, `pgHarness.newPool()` pools, the pools of `authority.postgres.test.ts` and the role-boundary test follow it. A
   test that really needs more passes `max` explicitly **with a reason in a comment**.
2. **Every pool and schema created through the helpers is closed at the end of the file at the latest** (`afterAll` registered by `pgTestSchema.ts`, `trackPool`), even if the test failed or forgot. A test that opens many fixtures closes
   each one as soon as it is done (an idle pool keeps its connections for 10 s).
3. **No scenario is reduced.** The cap bounds simultaneous CONNECTIONS, not CALLERS: 50 concurrent redemptions are still 50 concurrent calls (the surplus queues in the pool); 60 callers over 6 pools are still 60 callers over 6 pools. The
   lock-removal mutants below show the concurrency tests detect the same defects as before.

## The gate
`tests/support/pgConnectionPeak.ts` is a Vitest `globalSetup`. With `PG_PEAK_LIMIT` set it samples `pg_stat_activity` every 25 ms on one dedicated connection (subtracted), writes `pg-connection-peak.json`, and **fails the run if the peak exceeds the limit**.
CI sets `PG_PEAK_LIMIT=80` for the PostgreSQL job and uploads the report. Unset (the default), the sampler does not run.
* The peak is **sampled**: a spike shorter than the interval can be missed, so the figure is a lower bound; 80 leaves 20 connections of margin below `max_connections` for what the sampler cannot see.
* The gate decides nothing about concurrency and masks nothing: no retry, no reduction of callers. It turns a silent fragility into a visible failure.

## Is 80 compatible with the legitimate concurrent tests?
Measured on the same machine, PostgreSQL 16, 4 cores:

| run | before (PR #47 as first submitted) | before (main) | with the budget |
|---|---|---|---|
| PostgreSQL files together (5 runs) | 87–91 | 64–67 | **30–33** |
| whole suite (3 runs) | – | – | **30–33** |
| heaviest single files | isolation 58, redemption contract 63, redemption transaction 55, I32 60 | I32 60 | **27, 27, 25, 19** (I32 27); the others ≤ 14 |

The legitimate peak is about 33, i.e. 2.4 times under the limit: **no false failure in 8 runs**. The gate itself was checked in both directions: with 52 foreign connections held on the server, a run whose 141 tests all pass **fails** (peak 84 > 80, exit code 1); without them it passes.

## Concurrency is not weakened (lock-removal mutants)
For each writer (`append`, `issue`, `redeem`) the acquisition of the advisory lock was removed, and the concurrency-relevant PostgreSQL files (redemption transaction, redemption contract, one-ticket-per-action, `authority.postgres`, O2) were run on `main` (`f2c2e39`) and with the budget:

| mutant: lock not taken in | tests failing on `main` | with the budget | in common |
|---|---|---|---|
| `append` | 11 | 12 | 11 (the budget adds one: an interleaving-dependent test) |
| `issue` | 3 | 4 | 3 |
| `redeem` | 5 | 5 | 5 |

All three mutants are killed in both cases and **no test that detected a defect on `main` stopped detecting it**: a cap on connections does not make the suite blind to a missing lock.
