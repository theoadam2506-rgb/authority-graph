/**
 * The approval policy as a PURE function of (run state, decision kind, who has already approved): a REFERENCE MODEL. The authority is the SQL function
 * `record_decision` (ddl.ts), which recomputes the policy in the database under the run's row lock; this model exists so that the whole table can be tested exhaustively and so that a
 * differential test can prove the SQL and the model agree on every combination (tests/coordinator/policyDifferential.test.ts).
 *
 * Rules (each one is tested):
 *  - A refusal is NEVER silently ignored. A REJECT on a run that is not yet decided — PENDING, AWAITING_APPROVAL, or APPROVED but not yet DECIDED — is APPLIED: the run becomes
 *    REJECTED (terminal; a new request needs a NEW run), whatever approvals it had, together with its outbox event. A REJECT that cannot be applied (the run is already DECIDED, REJECTED
 *    or ABORTED) is still RECORDED in the decision log and returned as `lateRefusal`; after DECIDED it also gets its own durable outbox event (which does not and cannot cancel an
 *    effect that already ran).
 *  - An approval after a refusal is recorded and not applied (the refusal stands).
 *  - A reviewer counts at most once: a second APPROVE by the same reviewer is recorded, not applied (`ALREADY_APPROVED`).
 *  - The requester of a run cannot approve it (`REQUESTER_CANNOT_APPROVE`); the requester may refuse.
 *  - At most `maxActiveApprovals` reviewers hold an active approval (`APPROVER_LIMIT`).
 *  - A REVOKE withdraws the reviewer's own active approval; a revocation that drops the run below its quorum puts it back to AWAITING_APPROVAL.
 *  - The quorum is `required_approvals` DISTINCT reviewers (1, or 2 for SENSITIVE), set when approval is requested and immutable afterwards.
 */
import { LIMITS } from "./ddl.js";

export type RunState = "PENDING" | "AWAITING_APPROVAL" | "APPROVED" | "REJECTED" | "DECIDED" | "ABORTED";
export type DecisionKind = "APPROVE" | "REJECT" | "REVOKE";
export type Sensitivity = "ORDINARY" | "SENSITIVE";

export type Disposition =
  | "APPLIED"
  | "NOT_APPLIED:APPROVAL_NOT_REQUESTED"
  | "NOT_APPLIED:RUN_ALREADY_REJECTED"
  | "NOT_APPLIED:RUN_ALREADY_DECIDED"
  | "NOT_APPLIED:RUN_ABORTED"
  | "NOT_APPLIED:ALREADY_APPROVED"
  | "NOT_APPLIED:NO_ACTIVE_APPROVAL"
  | "NOT_APPLIED:REQUESTER_CANNOT_APPROVE"
  | "NOT_APPLIED:APPROVER_LIMIT"
  /** The row budget was exhausted: nothing was stored as a row, but the run's late-signal latch WAS raised (when the run is DECIDED). Never an error. */
  | "NOT_RECORDED:REFUSAL_BUDGET_EXHAUSTED"
  | "NOT_RECORDED:REVOCATION_BUDGET_EXHAUSTED";

export interface PolicyInput {
  readonly state: RunState;
  readonly kind: DecisionKind;
  readonly requiredApprovals: number | undefined;
  /** Number of distinct reviewers whose latest applied APPROVE/REVOKE is an APPROVE, BEFORE this decision. */
  readonly activeApprovals: number;
  /** Whether the deciding reviewer is one of them. */
  readonly reviewerHasActiveApproval: boolean;
  /** Whether the deciding reviewer is the requester of the run. */
  readonly reviewerIsRequester: boolean;
}

export interface PolicyOutcome {
  readonly applied: boolean;
  readonly disposition: Disposition;
  readonly nextState: RunState;
  /** A refusal that did not change the run: never silent, always reported. */
  readonly lateRefusal: boolean;
}

export function evaluateDecision(input: PolicyInput): PolicyOutcome {
  const { state, kind } = input;
  const notApplied = (disposition: Disposition): PolicyOutcome => ({ applied: false, disposition, nextState: state, lateRefusal: kind === "REJECT" });
  const refused: PolicyOutcome = { applied: true, disposition: "APPLIED", nextState: "REJECTED", lateRefusal: false };
  switch (state) {
    case "PENDING":
      return kind === "REJECT" ? refused : notApplied("NOT_APPLIED:APPROVAL_NOT_REQUESTED");
    case "REJECTED":
      return notApplied("NOT_APPLIED:RUN_ALREADY_REJECTED");
    case "DECIDED":
      return notApplied("NOT_APPLIED:RUN_ALREADY_DECIDED");
    case "ABORTED":
      return notApplied("NOT_APPLIED:RUN_ABORTED");
    case "AWAITING_APPROVAL":
    case "APPROVED": {
      const required = input.requiredApprovals;
      if (required === undefined) throw new Error("a run awaiting approval always has a quorum");
      if (kind === "REJECT") return refused;
      if (kind === "APPROVE") {
        if (input.reviewerIsRequester) return notApplied("NOT_APPLIED:REQUESTER_CANNOT_APPROVE");
        if (input.reviewerHasActiveApproval) return notApplied("NOT_APPLIED:ALREADY_APPROVED");
        if (input.activeApprovals >= LIMITS.maxActiveApprovals) return notApplied("NOT_APPLIED:APPROVER_LIMIT");
        const after = input.activeApprovals + 1;
        return { applied: true, disposition: "APPLIED", nextState: after >= required ? "APPROVED" : "AWAITING_APPROVAL", lateRefusal: false };
      }
      if (!input.reviewerHasActiveApproval) return notApplied("NOT_APPLIED:NO_ACTIVE_APPROVAL");
      const after = input.activeApprovals - 1;
      return { applied: true, disposition: "APPLIED", nextState: after >= required ? "APPROVED" : "AWAITING_APPROVAL", lateRefusal: false };
    }
  }
}
