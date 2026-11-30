/** The store's transitions against PostgreSQL (through the SECURITY DEFINER API): policy, forbidden transitions, version control, idempotency, identifiers, limits. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError, LIMITS, canonicalActorId } from "../../src/coordinator/index.js";
import { REQUESTER, approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness } from "./harness.js";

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
    expect((await h.store.createRun({ runId: r, requestedBy: REQUESTER })).run).toMatchObject({ state: "PENDING", version: 0 });
    expect((await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY" })).run).toMatchObject({ state: "AWAITING_APPROVAL", version: 1, requiredApprovals: 1 });
    const res = await h.store.recordDecision({ runId: r, decisionId: "d1", kind: "APPROVE", reviewerId: "alice" });
    expect(res).toMatchObject({ applied: true, disposition: "APPLIED", replay: false, run: { state: "APPROVED", version: 2 } });
  });

  it("a sensitive operation needs TWO DISTINCT approvers: one approver twice is not enough, the second distinct reviewer approves", async () => {
    const r = id();
    await awaitingRun(h, r, "SENSITIVE");
    expect((await h.store.getRun(r))?.requiredApprovals).toBe(2);
    expect((await h.store.recordDecision({ runId: r, decisionId: "d1", kind: "APPROVE", reviewerId: "alice" })).run.state).toBe("AWAITING_APPROVAL");
    const again = await h.store.recordDecision({ runId: r, decisionId: "d2", kind: "APPROVE", reviewerId: "alice" });
    expect(again).toMatchObject({ applied: false, disposition: "NOT_APPLIED:ALREADY_APPROVED", run: { state: "AWAITING_APPROVAL" } });
    expect((await h.store.recordDecision({ runId: r, decisionId: "d3", kind: "APPROVE", reviewerId: "bob" })).run.state).toBe("APPROVED");
    expect((await h.store.listDecisions(r)).map((x) => [x.reviewerId, x.applied])).toEqual([["alice", true], ["alice", false], ["bob", true]]); // the refused double count is IN the log
  });

  it("the requester cannot approve their own run (recorded, not applied) but can refuse it", async () => {
    const r = id();
    await awaitingRun(h, r);
    expect(await h.store.recordDecision({ runId: r, decisionId: "self", kind: "APPROVE", reviewerId: REQUESTER })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:REQUESTER_CANNOT_APPROVE", run: { state: "AWAITING_APPROVAL" } });
    expect(await h.store.recordDecision({ runId: r, decisionId: "self-no", kind: "REJECT", reviewerId: REQUESTER })).toMatchObject({ applied: true, run: { state: "REJECTED" } });
  });

  it("only the requester may request approval, and the policy minimum is held by the database (ordinary 1 by default, sensitive always 2)", async () => {
    const r = id();
    await h.store.createRun({ runId: r, requestedBy: REQUESTER });
    expect(await code(h.store.requestApproval({ runId: r, actor: "mallory", sensitivity: "ORDINARY" }))).toBe("NOT_REQUESTER");
    expect(await code(h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "SENSITIVE", requiredApprovals: 1 }))).toBe("POLICY_MISMATCH");
    expect((await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY", requiredApprovals: 2 })).run.requiredApprovals).toBe(2);
    expect(await code(h.store.createRun({ runId: r, requestedBy: "someone-else" }))).toBe("RUN_EXISTS");
  });

  it("a REFUSAL before an approval: the run is REJECTED, the later approval is recorded and NOT applied, the refusal is in the outbox", async () => {
    const r = id();
    await awaitingRun(h, r, "SENSITIVE");
    const rej = await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "too large" });
    expect(rej).toMatchObject({ applied: true, run: { state: "REJECTED" }, lateRefusal: false, outboxEventId: `coordinator:v1:${r}:RUN_REJECTED` });
    expect(await h.store.recordDecision({ runId: r, decisionId: "yes", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:RUN_ALREADY_REJECTED" });
    expect((await h.store.getRun(r))?.state).toBe("REJECTED");
    expect(await h.store.getOutbox(r)).toMatchObject({ kind: "RUN_REJECTED", payload: { outcome: "REJECTED", rejectedBy: "carol", reason: "too large", decisionId: "no", stateWhenRefused: "AWAITING_APPROVAL" } });
  });

  it("B3: a refusal on a PENDING run (approval not requested yet) REJECTS it atomically, with its outbox event; REJECTED is terminal and a new request needs a NEW run", async () => {
    const r = id();
    await h.store.createRun({ runId: r, requestedBy: REQUESTER });
    const rej = await h.store.recordDecision({ runId: r, decisionId: "early", kind: "REJECT", reviewerId: "carol", reason: "not this one" });
    expect(rej).toMatchObject({ applied: true, lateRefusal: false, run: { state: "REJECTED", version: 1 }, outboxEventId: `coordinator:v1:${r}:RUN_REJECTED` });
    expect((await h.store.getOutbox(r))?.payload).toMatchObject({ stateWhenRefused: "PENDING", requiredApprovals: null });
    expect(await code(h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY" }))).toBe("ILLEGAL_TRANSITION"); // cannot be revived
    expect(await code(h.store.abortRun({ runId: r, actor: REQUESTER }))).toBe("ILLEGAL_TRANSITION");
    expect((await h.store.createRun({ runId: r, requestedBy: REQUESTER })).created).toBe(false); // the same id stays the same (rejected) run
    const next = id();
    await awaitingRun(h, next); // a NEW run is the way forward
    expect((await h.store.recordDecision({ runId: next, decisionId: "ok", kind: "APPROVE", reviewerId: "alice" })).run.state).toBe("APPROVED");
  });

  it("an approval or a revocation on a PENDING run is recorded and not applied", async () => {
    const r = id();
    await h.store.createRun({ runId: r, requestedBy: REQUESTER });
    expect(await h.store.recordDecision({ runId: r, decisionId: "a", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:APPROVAL_NOT_REQUESTED", lateRefusal: false });
    expect((await h.store.getRun(r))?.state).toBe("PENDING");
  });

  it("a refusal after an approval, even after the full quorum, still rejects the run (it was not decided yet)", async () => {
    const r = id();
    await approvedRun(h, r, "SENSITIVE");
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
    expect(await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "bob", reason: "second thoughts" })).toMatchObject({ applied: true, run: { state: "REJECTED" } });
    expect((await h.store.getOutbox(r))?.payload).toMatchObject({ rejectedBy: "bob", activeApprovalCount: 2 });
  });

  it("B4: a refusal that arrives after the decision cannot change it, but is NEVER lost: recorded, flagged, run untouched — and it gets its OWN durable event that does not claim to cancel anything", async () => {
    const r = id();
    await approvedRun(h, r);
    const w = identity(r, "w1");
    const claim = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    await h.store.completeDecision({ ...w, fencingEpoch: claim.fencingEpoch, result: { ok: true } });
    const late = await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol", reason: "too late?" });
    expect(late).toMatchObject({ applied: false, lateRefusal: true, disposition: "NOT_APPLIED:RUN_ALREADY_DECIDED", run: { state: "DECIDED" }, outboxEventId: `coordinator:v1:${r}:RUN_LATE_REFUSAL:late` });
    expect((await h.store.listDecisions(r)).at(-1)).toMatchObject({ kind: "REJECT", reviewerId: "carol", applied: false, reason: "too late?" });
    const events = await h.store.listOutbox(r);
    expect(events.map((e) => e.kind)).toEqual(["RUN_APPROVED_DECIDED", "RUN_LATE_REFUSAL"]); // the decision event is untouched, the refusal is a separate one
    expect(events[1]?.payload).toMatchObject({ outcome: "LATE_REFUSAL", rejectedBy: "carol", runOutcome: "APPROVED", cancelsEffect: false, decidedFencingEpoch: claim.fencingEpoch });
    const replay = await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol", reason: "too late?" });
    expect(replay).toMatchObject({ replay: true, lateRefusal: true, outboxEventId: late.outboxEventId });
    expect(await h.store.listOutbox(r)).toHaveLength(2);
  });

  it("a refusal after ABORTED or REJECTED is recorded and flagged, without an event (there is no decision to refute)", async () => {
    const r = id();
    await awaitingRun(h, r);
    await h.store.abortRun({ runId: r, actor: REQUESTER, reason: "obsolete" });
    expect(await h.store.recordDecision({ runId: r, decisionId: "x", kind: "REJECT", reviewerId: "carol" })).toMatchObject({ applied: false, lateRefusal: true, disposition: "NOT_APPLIED:RUN_ABORTED", outboxEventId: undefined });
    expect(await h.store.listOutbox(r)).toHaveLength(0);
  });

  it("revocation: an approver withdraws; the run falls back to AWAITING_APPROVAL, a worker's completion then fails and it is told to stop renewing; a fresh approval restores it", async () => {
    const r = id();
    await approvedRun(h, r, "SENSITIVE");
    const w = identity(r, "w1");
    const claim = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    expect((await h.store.recordDecision({ runId: r, decisionId: "rv", kind: "REVOKE", reviewerId: "bob", reason: "changed my mind" })).run.state).toBe("AWAITING_APPROVAL");
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: claim.fencingEpoch }))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.store.renewClaim({ ...w, fencingEpoch: claim.fencingEpoch, leaseMs: 60_000 }))).toBe("ILLEGAL_TRANSITION");
    expect(await h.store.recordDecision({ runId: r, decisionId: "rv2", kind: "REVOKE", reviewerId: "carol" })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:NO_ACTIVE_APPROVAL" });
    expect((await h.store.recordDecision({ runId: r, decisionId: "again", kind: "APPROVE", reviewerId: "bob" })).run.state).toBe("APPROVED");
    expect((await h.store.completeDecision({ ...w, fencingEpoch: claim.fencingEpoch })).state).toBe("DECIDED"); // same live claim: still valid
  });

  it("concurrent decisions on one run serialize: 10 approvers + 3 refusals at once leave a consistent run, every decision recorded, exactly one decision event", async () => {
    const r = id();
    await awaitingRun(h, r, "ORDINARY", 2);
    const results = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => h.store.recordDecision({ runId: r, decisionId: `a${i}`, kind: "APPROVE", reviewerId: `rev${i}` })),
      ...Array.from({ length: 3 }, (_, i) => h.store.recordDecision({ runId: r, decisionId: `r${i}`, kind: "REJECT", reviewerId: `ref${i}` })),
    ]);
    const decisions = await h.store.listDecisions(r);
    expect(decisions).toHaveLength(13);
    const rejectedAt = decisions.findIndex((x) => x.kind === "REJECT" && x.applied);
    expect(rejectedAt).toBeGreaterThanOrEqual(0);
    expect((await h.store.getRun(r))?.state).toBe("REJECTED");
    expect(decisions.filter((x) => x.kind === "REJECT" && x.applied)).toHaveLength(1);
    expect(decisions.slice(rejectedAt + 1).every((x) => !x.applied)).toBe(true);
    expect(results.filter((x) => x.lateRefusal).length).toBe(decisions.filter((x) => x.kind === "REJECT" && !x.applied).length);
    expect((await h.store.listOutbox(r)).filter((e) => e.kind === "RUN_REJECTED")).toHaveLength(1);
  });

  it("a refusal on a PENDING run racing the request for approval: the refusal always ends up applied, or recorded as late-but-flagged; never lost", async () => {
    for (let i = 0; i < 12; i++) {
      const r = id();
      await h.store.createRun({ runId: r, requestedBy: REQUESTER });
      const [rej] = await Promise.all([
        h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol" }),
        h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY" }).catch((e: CoordinatorError) => e.code),
      ]);
      expect(rej.applied, `round ${i}`).toBe(true); // applicable in PENDING and in AWAITING_APPROVAL alike
      expect((await h.store.getRun(r))?.state).toBe("REJECTED");
    }
  });

  it("forbidden transitions are refused with a typed error and change nothing", async () => {
    const r = id();
    await h.store.createRun({ runId: r, requestedBy: REQUESTER });
    expect(await code(h.store.claimRun({ ...identity(r, "w"), leaseMs: 1000 }))).toBe("NOT_CLAIMABLE");
    await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY" });
    expect(await code(h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "SENSITIVE" }))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.store.claimRun({ ...identity(r, "w"), leaseMs: 1000 }))).toBe("NOT_CLAIMABLE");
    expect(await code(h.store.completeDecision({ ...identity(r, "w"), fencingEpoch: 1 }))).toBe("STALE_FENCING");
    await h.store.abortRun({ runId: r, actor: REQUESTER, reason: "because" });
    expect(await h.owner.query(`SELECT aborted_by, abort_reason FROM ${h.schema}.runs WHERE run_id = $1`, [r]).then((x) => x.rows[0])).toEqual({ aborted_by: REQUESTER, abort_reason: "because" });
    expect(await code(h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "SENSITIVE" }))).toBe("ILLEGAL_TRANSITION");
    expect((await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY" }))).toMatchObject({ replay: true, run: { state: "ABORTED" } }); // a late retry of the SAME request just learns the run was aborted
    expect(await h.store.recordDecision({ runId: r, decisionId: "z", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:RUN_ABORTED" });
    const done = id();
    await approvedRun(h, done);
    const w = identity(done, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch });
    expect(await code(h.store.abortRun({ runId: done, actor: REQUESTER }))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.store.claimRun({ ...identity(done, "w2"), leaseMs: 1000 }))).toBe("NOT_CLAIMABLE");
    expect(await code(h.store.recordDecision({ runId: "nope", decisionId: "x", kind: "APPROVE", reviewerId: "a" }))).toBe("RUN_NOT_FOUND");
  });

  it("version control: a caller that read an old version is refused (VERSION_CONFLICT) and nothing is written; a current version passes", async () => {
    const r = id();
    await h.store.createRun({ runId: r, requestedBy: REQUESTER });
    expect(await code(h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY", expectedVersion: 5 }))).toBe("VERSION_CONFLICT");
    expect((await h.store.getRun(r))?.version).toBe(0);
    await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY", expectedVersion: 0 });
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "v", kind: "APPROVE", reviewerId: "alice", expectedVersion: 0 }))).toBe("VERSION_CONFLICT");
    expect(await h.store.listDecisions(r)).toHaveLength(0);
    expect((await h.store.recordDecision({ runId: r, decisionId: "v", kind: "APPROVE", reviewerId: "alice", expectedVersion: 1 })).run.version).toBe(2);
  });

  it("two callers racing with the same expected version: exactly one transition happens", async () => {
    const r = id();
    await h.store.createRun({ runId: r, requestedBy: REQUESTER });
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => code(h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "ORDINARY", expectedVersion: 0 }))));
    expect((await h.store.getRun(r))?.version).toBe(1);
    expect(outcomes.filter((o) => o !== "NO_ERROR" && o !== "VERSION_CONFLICT")).toEqual([]);
    expect(outcomes.filter((o) => o === "NO_ERROR").length).toBeGreaterThanOrEqual(1);
  });

  it("retries are safe: createRun, requestApproval and recordDecision with the same ids return the same outcome with replay = true and write nothing more", async () => {
    const r = id();
    expect((await h.store.createRun({ runId: r, requestedBy: REQUESTER })).created).toBe(true);
    expect((await h.store.createRun({ runId: r, requestedBy: REQUESTER })).created).toBe(false);
    await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "SENSITIVE" });
    expect((await h.store.requestApproval({ runId: r, actor: REQUESTER, sensitivity: "SENSITIVE" })).replay).toBe(true);
    const first = await h.store.recordDecision({ runId: r, decisionId: "same", kind: "APPROVE", reviewerId: "alice" });
    const second = await h.store.recordDecision({ runId: r, decisionId: "same", kind: "APPROVE", reviewerId: "alice" });
    expect(second).toMatchObject({ replay: true, applied: first.applied, disposition: first.disposition });
    expect(await h.store.listDecisions(r)).toHaveLength(1);
    expect((await h.store.getRun(r))?.version).toBe(2);
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "same", kind: "REJECT", reviewerId: "alice" }))).toBe("DECISION_ID_REUSED");
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "same", kind: "APPROVE", reviewerId: "mallory" }))).toBe("DECISION_ID_REUSED");
  });

  it("identifiers are validated STRICTLY and never normalized: 'Alice', 'alice ', homoglyphs, empty, control characters and lone surrogates are refused, so spellings cannot become extra approvers", async () => {
    const r = id();
    await awaitingRun(h, r, "SENSITIVE");
    for (const bad of ["Alice", "alice ", " alice", "alice\n", "аlice" /* Cyrillic а */, "al\u0000ice", "\ud800", "a".repeat(129), "", "al ice", "ALICE@EXAMPLE.COM"]) {
      expect(await code(h.store.recordDecision({ runId: r, decisionId: "d", kind: "APPROVE", reviewerId: bad })), JSON.stringify(bad)).toBe("INVALID_INPUT");
    }
    for (const bad of ["", "run id", "a/b", "\ud801", "é", "x".repeat(129)]) expect(await code(h.store.createRun({ runId: bad, requestedBy: REQUESTER })), JSON.stringify(bad)).toBe("INVALID_INPUT");
    expect(await code(h.store.createRun({ runId: id(), requestedBy: "Requester" }))).toBe("INVALID_INPUT");
    expect(await h.store.listDecisions(r)).toHaveLength(0);
    // the canonicalizer is how a host maps its own spellings deliberately, before calling
    expect(canonicalActorId("Alice")).toBe("alice");
    expect(() => canonicalActorId("al ice")).toThrow();
    expect(() => canonicalActorId("\ud800")).toThrow();
    expect(canonicalActorId("alice@example.com")).toBe("alice@example.com");
  });

  it("B2: a valid refusal never fails because of earlier approvals: the number of active approvals is bounded, and a refusal after hundreds of attempts is still recorded", async () => {
    const r = id();
    await awaitingRun(h, r);
    await h.store.recordDecision({ runId: r, decisionId: "q", kind: "APPROVE", reviewerId: "alice" }); // quorum reached: the run is APPROVED, approvals keep coming
    const longId = (i: number): string => `${"r".repeat(120)}${String(i).padStart(6, "0")}`; // 126 characters, the longest legal ids
    const results: string[] = [];
    for (let i = 0; i < LIMITS.maxActiveApprovals + 20; i++) results.push((await h.store.recordDecision({ runId: r, decisionId: `x${i}`, kind: "APPROVE", reviewerId: longId(i) })).disposition);
    expect(results.filter((x) => x === "APPLIED")).toHaveLength(LIMITS.maxActiveApprovals - 1); // alice holds one of the slots
    expect(results.filter((x) => x === "NOT_APPLIED:APPROVER_LIMIT")).toHaveLength(21);
    const rej = await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "r".repeat(2000) });
    expect(rej).toMatchObject({ applied: true, run: { state: "REJECTED" } });
    expect(JSON.stringify((await h.store.getOutbox(r))?.payload).length).toBeLessThan(4_000); // the refusal payload does not grow with the approvers
  });

  it("B2: the decision log of a run is bounded, but a refusal still fits after the bound for the other kinds is reached", async () => {
    const r = id();
    await awaitingRun(h, r, "ORDINARY", 2);
    const kinds = await Promise.all(Array.from({ length: LIMITS.maxDecisions + 5 }, (_, i) => h.store.recordDecision({ runId: r, decisionId: `n${i}`, kind: "REVOKE", reviewerId: "ghost" }).then(() => "ok", (e: CoordinatorError) => e.code)));
    expect(kinds.filter((k) => k === "ok")).toHaveLength(LIMITS.maxDecisions);
    expect(new Set(kinds.filter((k) => k !== "ok"))).toEqual(new Set(["DECISION_LIMIT"]));
    expect(await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol" })).toMatchObject({ applied: true, run: { state: "REJECTED" } });
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "yes", kind: "APPROVE", reviewerId: "alice" }))).toBe("DECISION_LIMIT"); // explicit, not silent
  }, 120_000);

  it("reviewer identities are labelled as host assertions in every stored decision", async () => {
    const r = id();
    await approvedRun(h, r);
    expect((await h.store.listDecisions(r)).every((x) => x.identityAssurance === "HOST_ASSERTED")).toBe(true);
  });

  it("error messages carry no identifier of another party (they may be forwarded to a client)", async () => {
    const r = id();
    await approvedRun(h, r);
    await h.store.claimRun({ ...identity(r, "secret-holder-name"), leaseMs: 60_000 });
    const err = await h.store.claimRun({ ...identity(r, "intruder"), leaseMs: 60_000 }).catch((e: Error) => e);
    expect((err as CoordinatorError).code).toBe("CLAIM_HELD");
    expect((err as Error).message).not.toMatch(/secret-holder-name|intruder|requester1|alice/);
    const bad = await h.store.recordDecision({ runId: r, decisionId: "d", kind: "APPROVE", reviewerId: "Mallory X" }).catch((e: Error) => e);
    expect((bad as Error).message).not.toMatch(/Mallory/);
  });
});
