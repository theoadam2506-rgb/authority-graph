/** The store's conditional, locked transitions against PostgreSQL: policy, forbidden transitions, version control, idempotency. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { approvedRun, coordinatorHarness, databaseAvailable, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof CoordinatorError ? e.code : `OTHER:${(e as Error).message}`; }
  return "NO_ERROR";
}

d("transitions", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("trans"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const id = (): string => `t${++n}`;

  it("a run goes PENDING -> AWAITING_APPROVAL -> APPROVED with one approver for an ordinary operation, and every step bumps the version by one", async () => {
    const r = id();
    expect((await h.store.createRun(r)).run).toMatchObject({ state: "PENDING", version: 0 });
    expect((await h.store.requestApproval({ runId: r, sensitivity: "ORDINARY" })).run).toMatchObject({ state: "AWAITING_APPROVAL", version: 1, requiredApprovals: 1 });
    const res = await h.store.recordDecision({ runId: r, decisionId: "d1", kind: "APPROVE", reviewerId: "alice" });
    expect(res).toMatchObject({ applied: true, disposition: "APPLIED", replay: false });
    expect(res.run).toMatchObject({ state: "APPROVED", version: 2 });
  });

  it("a sensitive operation needs TWO DISTINCT approvers: one approver twice is not enough, the second distinct reviewer approves", async () => {
    const r = id();
    await h.store.createRun(r);
    expect((await h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE" })).run.requiredApprovals).toBe(2);
    expect((await h.store.recordDecision({ runId: r, decisionId: "d1", kind: "APPROVE", reviewerId: "alice" })).run.state).toBe("AWAITING_APPROVAL");
    const again = await h.store.recordDecision({ runId: r, decisionId: "d2", kind: "APPROVE", reviewerId: "alice" });
    expect(again).toMatchObject({ applied: false, disposition: "NOT_APPLIED:ALREADY_APPROVED" });
    expect(again.run.state).toBe("AWAITING_APPROVAL");
    expect((await h.store.recordDecision({ runId: r, decisionId: "d3", kind: "APPROVE", reviewerId: "bob" })).run.state).toBe("APPROVED");
    expect((await h.store.listDecisions(r)).map((x) => [x.reviewerId, x.applied])).toEqual([["alice", true], ["alice", false], ["bob", true]]); // the refused double count is IN the log
  });

  it("the policy can be configured: a SENSITIVE request below the minimum is refused, an ORDINARY one may ask for two", async () => {
    const r = id();
    await h.store.createRun(r);
    expect(await code(h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE", requiredApprovals: 1 }))).toBe("POLICY_MISMATCH");
    expect((await h.store.requestApproval({ runId: r, sensitivity: "ORDINARY", requiredApprovals: 2 })).run.requiredApprovals).toBe(2);
    const strict = h.newStore(h.worker, { approvalPolicy: { ORDINARY: 2, SENSITIVE: 2 } });
    const s = id();
    await strict.createRun(s);
    expect(await code(strict.requestApproval({ runId: s, sensitivity: "ORDINARY", requiredApprovals: 1 }))).toBe("POLICY_MISMATCH");
  });

  it("a refusal before an approval: the run is REJECTED, the later approval is recorded and NOT applied, the refusal is in the outbox", async () => {
    const r = id();
    await h.store.createRun(r);
    await h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE" });
    const rej = await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "too large" });
    expect(rej).toMatchObject({ applied: true, run: { state: "REJECTED" }, lateRefusal: false });
    expect(rej.outboxEventId).toBe(`coordinator:v1:${r}:RUN_REJECTED`);
    const late = await h.store.recordDecision({ runId: r, decisionId: "yes", kind: "APPROVE", reviewerId: "alice" });
    expect(late).toMatchObject({ applied: false, disposition: "NOT_APPLIED:RUN_ALREADY_REJECTED" });
    expect((await h.store.getRun(r))?.state).toBe("REJECTED");
    expect(await h.store.getOutbox(r)).toMatchObject({ kind: "RUN_REJECTED", payload: { outcome: "REJECTED", rejectedBy: "carol", reason: "too large", decisionId: "no" } });
  });

  it("a refusal after an approval, even after the full quorum, still rejects the run (it was not decided yet)", async () => {
    const r = id();
    await approvedRun(h, r, "SENSITIVE");
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
    const rej = await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "bob", reason: "second thoughts" });
    expect(rej).toMatchObject({ applied: true, run: { state: "REJECTED" } });
    expect((await h.store.getOutbox(r))?.payload).toMatchObject({ rejectedBy: "bob", activeApprovers: ["alice", "bob"] });
  });

  it("a refusal that arrives after the decision cannot change it, but is NEVER lost: recorded, flagged lateRefusal, run untouched", async () => {
    const r = id();
    await approvedRun(h, r);
    const claim = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 });
    await h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: claim.fencingEpoch, result: { ok: true } });
    const late = await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol", reason: "too late?" });
    expect(late).toMatchObject({ applied: false, lateRefusal: true, disposition: "NOT_APPLIED:RUN_ALREADY_DECIDED", run: { state: "DECIDED" } });
    expect((await h.store.listDecisions(r)).at(-1)).toMatchObject({ kind: "REJECT", reviewerId: "carol", applied: false, reason: "too late?" });
  });

  it("a refusal on a run whose approval was never requested is recorded too (and reported)", async () => {
    const r = id();
    await h.store.createRun(r);
    expect(await h.store.recordDecision({ runId: r, decisionId: "x", kind: "REJECT", reviewerId: "carol" })).toMatchObject({ applied: false, lateRefusal: true, disposition: "NOT_APPLIED:APPROVAL_NOT_REQUESTED" });
    expect(await h.store.listDecisions(r)).toHaveLength(1);
  });

  it("revocation: an approver withdraws; the run falls back to AWAITING_APPROVAL and a worker's completion then fails; a fresh approval restores it", async () => {
    const r = id();
    await approvedRun(h, r, "SENSITIVE");
    const claim = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 });
    expect((await h.store.recordDecision({ runId: r, decisionId: "rv", kind: "REVOKE", reviewerId: "bob", reason: "changed my mind" })).run.state).toBe("AWAITING_APPROVAL");
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: claim.fencingEpoch }))).toBe("ILLEGAL_TRANSITION");
    expect(await h.store.recordDecision({ runId: r, decisionId: "rv2", kind: "REVOKE", reviewerId: "carol" })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:NO_ACTIVE_APPROVAL" });
    expect((await h.store.recordDecision({ runId: r, decisionId: "again", kind: "APPROVE", reviewerId: "bob" })).run.state).toBe("APPROVED");
    expect((await h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: claim.fencingEpoch })).run.state).toBe("DECIDED"); // same live claim: still valid
  });

  it("concurrent decisions on one run serialize: 10 approvers + 3 refusals at once leave a consistent run, every decision recorded, exactly one outbox event", async () => {
    const r = id();
    await h.store.createRun(r);
    await h.store.requestApproval({ runId: r, sensitivity: "ORDINARY", requiredApprovals: 2 });
    const calls = [
      ...Array.from({ length: 10 }, (_, i) => h.store.recordDecision({ runId: r, decisionId: `a${i}`, kind: "APPROVE", reviewerId: `rev${i}` })),
      ...Array.from({ length: 3 }, (_, i) => h.store.recordDecision({ runId: r, decisionId: `r${i}`, kind: "REJECT", reviewerId: `ref${i}` })),
    ];
    const results = await Promise.all(calls);
    const decisions = await h.store.listDecisions(r);
    expect(decisions).toHaveLength(13); // nothing lost, nothing silent
    const rejectedAt = decisions.findIndex((x) => x.kind === "REJECT" && x.applied);
    expect(rejectedAt).toBeGreaterThanOrEqual(0); // a refusal always wins eventually: the run is REJECTED
    expect((await h.store.getRun(r))?.state).toBe("REJECTED");
    expect(decisions.filter((x) => x.kind === "REJECT" && x.applied)).toHaveLength(1); // exactly one refusal is the cause
    expect(decisions.slice(rejectedAt + 1).every((x) => !x.applied)).toBe(true); // everything after it is recorded, not applied
    expect(results.filter((x) => x.lateRefusal).length).toBe(decisions.filter((x) => x.kind === "REJECT" && !x.applied).length);
    expect((await h.owner.query(`SELECT count(*)::int AS n FROM ${h.schema}.outbox WHERE run_id = $1`, [r])).rows[0].n).toBe(1);
  });

  it("forbidden transitions are refused by the store with a typed error, and change nothing", async () => {
    const r = id();
    await h.store.createRun(r);
    expect(await code(h.store.claimRun({ runId: r, workerId: "w", leaseMs: 1000 }))).toBe("NOT_CLAIMABLE"); // PENDING
    await h.store.requestApproval({ runId: r, sensitivity: "ORDINARY" });
    expect(await code(h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE" }))).toBe("ILLEGAL_TRANSITION"); // another policy
    expect(await code(h.store.claimRun({ runId: r, workerId: "w", leaseMs: 1000 }))).toBe("NOT_CLAIMABLE"); // AWAITING
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w", fencingEpoch: 1 }))).toBe("STALE_FENCING"); // no claim
    await h.store.abortRun({ runId: r });
    expect(await code(h.store.requestApproval({ runId: r, sensitivity: "ORDINARY" }))).toBe("ILLEGAL_TRANSITION");
    expect(await h.store.recordDecision({ runId: r, decisionId: "z", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:RUN_ABORTED" });
    const done = id();
    await approvedRun(h, done);
    const c = await h.store.claimRun({ runId: done, workerId: "w", leaseMs: 60_000 });
    await h.store.completeDecision({ runId: done, workerId: "w", fencingEpoch: c.fencingEpoch });
    expect(await code(h.store.abortRun({ runId: done }))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.store.claimRun({ runId: done, workerId: "w2", leaseMs: 1000 }))).toBe("NOT_CLAIMABLE");
    expect(await code(h.store.getRun("nope").then(() => h.store.recordDecision({ runId: "nope", decisionId: "x", kind: "APPROVE", reviewerId: "a" })))).toBe("RUN_NOT_FOUND");
  });

  it("version control: a caller that read an old version is refused (VERSION_CONFLICT) and nothing is written; a current version passes", async () => {
    const r = id();
    await h.store.createRun(r);
    expect(await code(h.store.requestApproval({ runId: r, sensitivity: "ORDINARY", expectedVersion: 5 }))).toBe("VERSION_CONFLICT");
    expect((await h.store.getRun(r))?.version).toBe(0);
    await h.store.requestApproval({ runId: r, sensitivity: "ORDINARY", expectedVersion: 0 });
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "v", kind: "APPROVE", reviewerId: "a", expectedVersion: 0 }))).toBe("VERSION_CONFLICT");
    expect(await h.store.listDecisions(r)).toHaveLength(0); // the stale decision was not recorded
    expect((await h.store.recordDecision({ runId: r, decisionId: "v", kind: "APPROVE", reviewerId: "a", expectedVersion: 1 })).run.version).toBe(2);
  });

  it("two callers racing with the same expected version: exactly one wins, the other gets VERSION_CONFLICT", async () => {
    const r = id();
    await h.store.createRun(r);
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => code(h.store.requestApproval({ runId: r, sensitivity: "ORDINARY", expectedVersion: 0 }))));
    // the winner applies; callers arriving after it see the same policy (a replay, no error) or a version conflict: never two applications
    expect((await h.store.getRun(r))?.version).toBe(1);
    expect(outcomes.filter((o) => o !== "NO_ERROR" && o !== "VERSION_CONFLICT")).toEqual([]);
    expect(outcomes.filter((o) => o === "NO_ERROR").length).toBeGreaterThanOrEqual(1);
  });

  it("retries are safe: createRun, requestApproval and recordDecision with the same ids return the same outcome with replay = true and write nothing more", async () => {
    const r = id();
    expect((await h.store.createRun(r)).created).toBe(true);
    expect((await h.store.createRun(r)).created).toBe(false);
    await h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE" });
    expect((await h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE" })).replay).toBe(true);
    const first = await h.store.recordDecision({ runId: r, decisionId: "same", kind: "APPROVE", reviewerId: "alice" });
    const second = await h.store.recordDecision({ runId: r, decisionId: "same", kind: "APPROVE", reviewerId: "alice" });
    expect(second).toMatchObject({ replay: true, applied: first.applied, disposition: first.disposition });
    expect((await h.store.listDecisions(r))).toHaveLength(1);
    expect((await h.store.getRun(r))?.version).toBe(2);
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "same", kind: "REJECT", reviewerId: "alice" }))).toBe("DECISION_ID_REUSED");
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "same", kind: "APPROVE", reviewerId: "mallory" }))).toBe("DECISION_ID_REUSED");
  });

  it("input is validated (no empty ids, no oversized payload, no unknown kind)", async () => {
    expect(await code(h.store.createRun(""))).toBe("INVALID_INPUT");
    expect(await code(h.store.recordDecision({ runId: "r", decisionId: "d", kind: "MAYBE" as never, reviewerId: "a" }))).toBe("INVALID_INPUT");
    expect(await code(h.store.claimRun({ runId: "r", workerId: "w", leaseMs: 0 }))).toBe("INVALID_INPUT");
    const r = id();
    await approvedRun(h, r);
    const c = await h.store.claimRun({ runId: r, workerId: "w", leaseMs: 60_000 });
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w", fencingEpoch: c.fencingEpoch, result: "x".repeat(70_000) }))).toBe("INVALID_INPUT");
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
  });

  it("reviewer identities are labelled as host assertions in every stored decision", async () => {
    const r = id();
    await approvedRun(h, r);
    expect((await h.store.listDecisions(r)).every((x) => x.identityAssurance === "HOST_ASSERTED")).toBe(true);
  });
});
