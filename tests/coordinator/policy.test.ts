/** The approval policy as a pure table: every (state, kind, who-approved) combination, no database. */
import { describe, expect, it } from "vitest";
import { LIMITS, evaluateDecision, type DecisionKind, type PolicyInput, type RunState } from "../../src/coordinator/index.js";

const base = { reviewerIsRequester: false } as const;
const input = (i: Omit<PolicyInput, "reviewerIsRequester"> & { reviewerIsRequester?: boolean }): PolicyInput => ({ ...base, ...i });

const STATES: RunState[] = ["PENDING", "AWAITING_APPROVAL", "APPROVED", "REJECTED", "DECIDED", "ABORTED"];
const KINDS: DecisionKind[] = ["APPROVE", "REJECT", "REVOKE"];

describe("evaluateDecision", () => {
  it("a refusal is never silent: for every state it is either APPLIED (run REJECTED) or flagged lateRefusal with the reason", () => {
    for (const state of STATES) {
      const o = evaluateDecision(input({ state, kind: "REJECT", requiredApprovals: state === "PENDING" || state === "ABORTED" ? undefined : 1, activeApprovals: 0, reviewerHasActiveApproval: false }));
      if (state === "PENDING" || state === "AWAITING_APPROVAL" || state === "APPROVED") expect(o).toMatchObject({ applied: true, nextState: "REJECTED", lateRefusal: false }); // a refusal always applies before the decision, even before approval was requested
      else expect(o).toMatchObject({ applied: false, lateRefusal: true, nextState: state });
      expect(o.applied || o.disposition.startsWith("NOT_APPLIED:")).toBe(true);
    }
  });
  it("a refusal after approvals (even a full quorum, before the decision) wins", () => {
    expect(evaluateDecision(input({ state: "APPROVED", kind: "REJECT", requiredApprovals: 2, activeApprovals: 2, reviewerHasActiveApproval: false }))).toMatchObject({ applied: true, nextState: "REJECTED" });
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "REJECT", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: true }))).toMatchObject({ applied: true, nextState: "REJECTED" });
  });
  it("an approval or a revocation after a refusal / a decision / an abort is recorded and not applied", () => {
    for (const state of ["REJECTED", "DECIDED", "ABORTED"] as RunState[]) for (const kind of ["APPROVE", "REVOKE"] as DecisionKind[]) {
      expect(evaluateDecision(input({ state, kind, requiredApprovals: 1, activeApprovals: 1, reviewerHasActiveApproval: true }))).toMatchObject({ applied: false, nextState: state, lateRefusal: false });
    }
  });
  it("one approver: the first approval reaches the quorum; the same reviewer cannot count twice", () => {
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 1, activeApprovals: 0, reviewerHasActiveApproval: false }))).toMatchObject({ applied: true, nextState: "APPROVED" });
    expect(evaluateDecision(input({ state: "APPROVED", kind: "APPROVE", requiredApprovals: 1, activeApprovals: 1, reviewerHasActiveApproval: true }))).toMatchObject({ applied: false, disposition: "NOT_APPLIED:ALREADY_APPROVED" });
  });
  it("two approvers: one approval is not enough, a second DISTINCT reviewer completes it, the same reviewer twice does not", () => {
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: 0, reviewerHasActiveApproval: false }))).toMatchObject({ applied: true, nextState: "AWAITING_APPROVAL" });
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: true }))).toMatchObject({ applied: false, nextState: "AWAITING_APPROVAL" });
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: false }))).toMatchObject({ applied: true, nextState: "APPROVED" });
  });
  it("revocation: withdraws an own approval, drops below the quorum back to AWAITING, and a reviewer with no active approval cannot revoke", () => {
    expect(evaluateDecision(input({ state: "APPROVED", kind: "REVOKE", requiredApprovals: 2, activeApprovals: 2, reviewerHasActiveApproval: true }))).toMatchObject({ applied: true, nextState: "AWAITING_APPROVAL" });
    expect(evaluateDecision(input({ state: "APPROVED", kind: "REVOKE", requiredApprovals: 1, activeApprovals: 2, reviewerHasActiveApproval: true }))).toMatchObject({ applied: true, nextState: "APPROVED" });
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "REVOKE", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: false }))).toMatchObject({ applied: false, disposition: "NOT_APPLIED:NO_ACTIVE_APPROVAL" });
  });
  it("a REJECT on a PENDING run rejects it (terminal); an approval or a revocation there is recorded, not applied", () => {
    expect(evaluateDecision(input({ state: "PENDING", kind: "REJECT", requiredApprovals: undefined, activeApprovals: 0, reviewerHasActiveApproval: false }))).toMatchObject({ applied: true, nextState: "REJECTED" });
    for (const kind of ["APPROVE", "REVOKE"] as DecisionKind[]) expect(evaluateDecision(input({ state: "PENDING", kind, requiredApprovals: undefined, activeApprovals: 0, reviewerHasActiveApproval: false }))).toMatchObject({ applied: false, disposition: "NOT_APPLIED:APPROVAL_NOT_REQUESTED", lateRefusal: false });
  });
  it("the requester can refuse but never approve their own run", () => {
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 1, activeApprovals: 0, reviewerHasActiveApproval: false, reviewerIsRequester: true }))).toMatchObject({ applied: false, disposition: "NOT_APPLIED:REQUESTER_CANNOT_APPROVE" });
    expect(evaluateDecision(input({ state: "AWAITING_APPROVAL", kind: "REJECT", requiredApprovals: 1, activeApprovals: 0, reviewerHasActiveApproval: false, reviewerIsRequester: true }))).toMatchObject({ applied: true, nextState: "REJECTED" });
  });
  it("the number of active approvals is bounded, and a refusal is never subject to that bound", () => {
    const full = { state: "AWAITING_APPROVAL", requiredApprovals: 2, activeApprovals: LIMITS.maxActiveApprovals, reviewerHasActiveApproval: false } as const;
    expect(evaluateDecision(input({ ...full, kind: "APPROVE" }))).toMatchObject({ applied: false, disposition: "NOT_APPLIED:APPROVER_LIMIT" });
    expect(evaluateDecision(input({ ...full, kind: "REJECT" }))).toMatchObject({ applied: true, nextState: "REJECTED" });
  });
});
