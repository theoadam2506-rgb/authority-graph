/**
 * The approval policy as a PURE function of (run state, decision kind, who has already approved): no I/O, so that the whole table can be tested exhaustively and
 * the store only has to apply what this returns under a row lock.
 *
 * Rules (each one is tested):
 *  - A refusal is NEVER silently ignored. A REJECT on a run that can still be refused (AWAITING_APPROVAL or APPROVED-but-not-yet-decided) is APPLIED: the run becomes
 *    REJECTED, whatever approvals it had. A REJECT that cannot be applied (the run is not awaiting approval yet, is already DECIDED, ABORTED or REJECTED) is still RECORDED
 *    in the decision log, returned to the caller as `lateRefusal`, with the reason in `disposition`.
 *  - An approval after a refusal is recorded and not applied (the refusal stands).
 *  - A reviewer counts at most once: a second APPROVE by the same reviewer is recorded, not applied (`ALREADY_APPROVED`).
 *  - A REVOKE withdraws the reviewer's own active approval; a revocation that drops the run below its quorum puts it back to AWAITING_APPROVAL.
 *  - The quorum is `required_approvals` DISTINCT reviewers (1, or 2 for SENSITIVE), set when approval is requested and immutable afterwards.
 */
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
  | "NOT_APPLIED:NO_ACTIVE_APPROVAL";

export interface PolicyInput {
  readonly state: RunState;
  readonly kind: DecisionKind;
  readonly requiredApprovals: number | undefined;
  /** Number of distinct reviewers whose latest applied APPROVE/REVOKE is an APPROVE, BEFORE this decision. */
  readonly activeApprovals: number;
  /** Whether the deciding reviewer is one of them. */
  readonly reviewerHasActiveApproval: boolean;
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
  switch (state) {
    case "PENDING":
      return notApplied("NOT_APPLIED:APPROVAL_NOT_REQUESTED");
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
      if (kind === "REJECT") return { applied: true, disposition: "APPLIED", nextState: "REJECTED", lateRefusal: false };
      if (kind === "APPROVE") {
        if (input.reviewerHasActiveApproval) return notApplied("NOT_APPLIED:ALREADY_APPROVED");
        const after = input.activeApprovals + 1;
        return { applied: true, disposition: "APPLIED", nextState: after >= required ? "APPROVED" : "AWAITING_APPROVAL", lateRefusal: false };
      }
      if (!input.reviewerHasActiveApproval) return notApplied("NOT_APPLIED:NO_ACTIVE_APPROVAL");
      const after = input.activeApprovals - 1;
      return { applied: true, disposition: "APPLIED", nextState: after >= required ? "APPROVED" : "AWAITING_APPROVAL", lateRefusal: false };
    }
  }
}

/** The quorum a host-configured policy requires for a sensitivity. A request may ask for MORE than the policy (never less). */
export interface ApprovalPolicy {
  readonly ORDINARY: 1 | 2;
  readonly SENSITIVE: 2;
}
export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = { ORDINARY: 1, SENSITIVE: 2 };
