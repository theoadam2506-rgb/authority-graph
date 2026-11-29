/** The approval policy as a pure table: every (state, kind, who-approved) combination, no database. */
import { describe, expect, it } from "vitest";
import { evaluateDecision, type DecisionKind, type RunState } from "../../src/coordinator/index.js";

const STATES: RunState[] = ["PENDING", "AWAITING_APPROVAL", "APPROVED", "REJECTED", "DECIDED", "ABORTED"];
const KINDS: DecisionKind[] = ["APPROVE", "REJECT", "REVOKE"];

describe("evaluateDecision", () => {
  it("a refusal is never silent: for every state it is either APPLIED (run REJECTED) or flagged lateRefusal with the reason", () => {
    for (const state of STATES) {
      const o = evaluateDecision({ state, kind: "REJECT", requiredApprovals: state === "PENDING" || state === "ABORTED" ? undefined : 1, activeApprovals: 0, reviewerHasActiveApproval: false });
      if (state === "AWAITING_APPROVAL" || state === "APPROVED") expect(o).toMatchObject({ applied: true, nextState: "REJECTED", lateRefusal: false });
      else expect(o).toMatchObject({ applied: false, lateRefusal: true, nextState: state });
      expect(o.applied || o.disposition.startsWith("NOT_APPLIED:")).toBe(true);
    }
  });
  it("a refusal after approvals (even a full quorum, before the decision) wins", () => {
    expect(evaluateDecision({ state: "APPROVED", kind: "REJECT", requiredApprovals: 2, activeApprovals: 2, reviewerHasActiveApproval: false })).toMatchObject({ applied: true, nextState: "REJECTED" });
    expect(evaluateDecision({ state: "AWAITING_APPROVAL", kind: "REJECT", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: true })).toMatchObject({ applied: true, nextState: "REJECTED" });
  });
  it("an approval or a revocation after a refusal / a decision / an abort is recorded and not applied", () => {
    for (const state of ["REJECTED", "DECIDED", "ABORTED"] as RunState[]) for (const kind of ["APPROVE", "REVOKE"] as DecisionKind[]) {
      expect(evaluateDecision({ state, kind, requiredApprovals: 1, activeApprovals: 1, reviewerHasActiveApproval: true })).toMatchObject({ applied: false, nextState: state, lateRefusal: false });
    }
  });
  it("one approver: the first approval reaches the quorum; the same reviewer cannot count twice", () => {
    expect(evaluateDecision({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 1, activeApprovals: 0, reviewerHasActiveApproval: false })).toMatchObject({ applied: true, nextState: "APPROVED" });
    expect(evaluateDecision({ state: "APPROVED", kind: "APPROVE", requiredApprovals: 1, activeApprovals: 1, reviewerHasActiveApproval: true })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:ALREADY_APPROVED" });
  });
  it("two approvers: one approval is not enough, a second DISTINCT reviewer completes it, the same reviewer twice does not", () => {
    expect(evaluateDecision({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: 0, reviewerHasActiveApproval: false })).toMatchObject({ applied: true, nextState: "AWAITING_APPROVAL" });
    expect(evaluateDecision({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: true })).toMatchObject({ applied: false, nextState: "AWAITING_APPROVAL" });
    expect(evaluateDecision({ state: "AWAITING_APPROVAL", kind: "APPROVE", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: false })).toMatchObject({ applied: true, nextState: "APPROVED" });
  });
  it("revocation: withdraws an own approval, drops below the quorum back to AWAITING, and a reviewer with no active approval cannot revoke", () => {
    expect(evaluateDecision({ state: "APPROVED", kind: "REVOKE", requiredApprovals: 2, activeApprovals: 2, reviewerHasActiveApproval: true })).toMatchObject({ applied: true, nextState: "AWAITING_APPROVAL" });
    expect(evaluateDecision({ state: "APPROVED", kind: "REVOKE", requiredApprovals: 1, activeApprovals: 2, reviewerHasActiveApproval: true })).toMatchObject({ applied: true, nextState: "APPROVED" });
    expect(evaluateDecision({ state: "AWAITING_APPROVAL", kind: "REVOKE", requiredApprovals: 2, activeApprovals: 1, reviewerHasActiveApproval: false })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:NO_ACTIVE_APPROVAL" });
  });
  it("a decision on a run whose approval was never requested is recorded, not applied", () => {
    for (const kind of KINDS) expect(evaluateDecision({ state: "PENDING", kind, requiredApprovals: undefined, activeApprovals: 0, reviewerHasActiveApproval: false })).toMatchObject({ applied: false, disposition: "NOT_APPLIED:APPROVAL_NOT_REQUESTED" });
  });
});
