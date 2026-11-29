# PostgreSQL tests that failed intermittently on `main`: what they were, and what they were not

Rule followed: **no failure is hidden by a retry** (no `retry`, no re-run-on-failure in CI); every intermittent failure is classified as a test-harness problem or as a real concurrency defect, with the way it was shown.

## Observed
Full-suite runs on a clean checkout of `main` before PR #45 (`50a6c6e`, 10 runs on one machine, PostgreSQL 16, `max_connections = 100`): **2 failed** — one `concurrent callers…` and one
`6 processes released at once…`. After PR #45 (`9e116e0`): **15 runs, 0 failures**. (On the PR branches the same two classes of failure reappeared whenever a change increased the number of simultaneous connections or
compared racy outcomes; both are covered below.)

## 1. `O2-1 on PostgreSQL 16 > concurrent callers: …` (tests/sdk/o2Backends.test.ts) — **test-assertion problem, not a defect**
*Symptom:* `expected 6 to be +0`, about 2 runs in 12 under CPU pinning, in either direction (the frozen pre-O2 implementation shows it too).
*Cause:* the test compared, between two independent runs, **which actions win the last tickets of a shared budget** (the six identical calls of "same" got 6 `AUTHORIZED` in one run and 6 `CAPACITY_EXCEEDED` in the other). That is a race
between independent callers: both outcomes are correct. *How it was shown:* the two outcomes occur inside one and the same implementation; a controlled-order test shows the winner depends only on arrival order.
*Fix (merged, #45):* per-run invariants (one request and at most one ticket per action, budget respected, every grant valid for the frozen engine, deterministic counts, outcomes within the allowed set — including
`ACTION_ID_REUSED_WITH_DIFFERENT_CALL`, which a late clash call legitimately gets). Verification: 0 failures in 70 × 8 rounds under CPU pinning.

## 2. `redemption across real OS processes > 6 processes released at once…` (tests/storage/postgresRedemptionProcesses.test.ts) — **harness resource exhaustion, not a concurrency defect**
*Symptom:* `worker exited before "RESULT": ` — with an empty message (1 run in 10 on old `main`, 0 in 15 afterwards).
*Cause:* the PostgreSQL test files run **in parallel against one server** (default `max_connections = 100`). When the number of simultaneous connections reaches the limit, a worker's first query fails with
`sorry, too many clients already`, the worker exits with code 1, and the test reports the exit. The message was empty because the harness read the child's stderr when the process emitted `exit`, which can come before its stderr has been read.
*How it was shown (reproducible):* hold 93 idle connections on the server, then run the test alone → `worker exited before "READY": exit code 1; stderr: … error: sorry, too many clients already`. With 88–90 held connections it passes. When workers do run, the
outcome is the expected one (exactly one redemption, the others `ALREADY_REDEEMED` / `REDEMPTION_COLLISION`): **this is not a redemption race.**
*Change in this PR:* the harness takes the child's diagnostic at `close` (exit code, signal, stderr) so the cause is visible. No retry. 
*Not fixed here:* the connection headroom itself (see 3).

## 3. Connection headroom — the common cause of "random" PostgreSQL failures
Peak simultaneous connections in a full run were measured at about 60–72 (sampled), and single tests open many: the 60-caller I32 test opened up to 60 (6 pools of 10), the interruption matrix of PR #47 had to be kept
to pools of 4. A change that adds connections can make the suite fail **deterministically** ("too many clients already"; seen on PR #47 until the footprint was reduced: the I32 test now uses pools of 4, peak 60 → 24).
*Open (not done):* CI's PostgreSQL service uses the default `max_connections = 100` and cannot be started with another value through `services:`; options are to limit file parallelism for the PostgreSQL files, or to cap each test pool. Until then: keep
test pools small (`pgHarness.newPool(max)`), and read "too many clients already" as a harness failure.

## 4. What was a real defect (and is not in this list)
The interrupted-transaction tests of PR #47 found a **real** defect, unrelated to flakiness: `append()` and `issue()` left an `error` event on a checked-out client unhandled when its connection was lost (an uncaught exception in the host process). It is fixed in PR #47.
Two tests I wrote (in drafts) were also wrong and are fixed: a lock holder that a failed assertion left open (blocking every later test on the database-wide advisory lock) and a "kill" that terminated other test files' sessions.

## How to tell a harness failure from a defect
| signal | harness | defect |
|---|---|---|
| message | `too many clients already`, `worker exited…`, timeouts while a lock is held by a test | an assertion about journal content (duplicate ticket, budget exceeded, sequence gap, grant invalid for the frozen engine) |
| reproduces with | connections held / CPU pinning, whatever the code | the same schedule, with fewer resources |
| passes alone | yes | no |
Any failure of the second column on `main` is a stop-the-line event, never a retry.
