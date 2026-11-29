/**
 * Durable coordinator store (first production PR: storage and transitions only).
 *
 * What this is NOT, so that nobody mistakes it: reviewer identities are HOST ASSERTIONS (a string the host passes in; nothing here authenticates a person: no OIDC, no
 * signature), snapshots are not sealed, nothing reconciles an external effect, and the outbox is only written, never delivered to Authority by this module. "Exactly-once"
 * is not claimed anywhere: every operation is retry-safe (idempotent or conditional), and an uncertain COMMIT is reported as such.
 *
 * Mechanics. Every operation is ONE READ COMMITTED transaction (the repository's explicit level) that first locks the run row (`SELECT … FOR UPDATE`; the claim is then read under that same lock), then applies a conditional transition: the state and version it read are the ones it writes from, a worker's fencing epoch is checked
 * against the claim row in the SAME transaction, and the database triggers (ddl.ts) re-check the same rules independently of this code.
 */
import type { Pool, PoolClient } from "pg";
import { beginReadCommitted, safeRollback, watchClient } from "../storage/postgresEventStore.js";
import { DEFAULT_COORDINATOR_SCHEMA, assertIdentifier } from "./ddl.js";
import { DEFAULT_APPROVAL_POLICY, evaluateDecision, type ApprovalPolicy, type Disposition, type DecisionKind, type RunState, type Sensitivity } from "./policy.js";

export type CoordinatorErrorCode =
  | "INVALID_INPUT"
  | "RUN_NOT_FOUND"
  | "ILLEGAL_TRANSITION"
  | "POLICY_MISMATCH"
  | "VERSION_CONFLICT"
  | "NOT_CLAIMABLE"
  | "CLAIM_HELD"
  | "STALE_FENCING"
  | "CLAIM_EXPIRED"
  | "DECISION_ID_REUSED"
  | "PAYLOAD_MISMATCH"
  | "STORAGE_REJECTED"
  | "COMMIT_UNCERTAIN";

export class CoordinatorError extends Error {
  constructor(readonly code: CoordinatorErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "CoordinatorError";
  }
}

export interface RunRecord {
  readonly runId: string;
  readonly state: RunState;
  readonly version: number;
  readonly requiredApprovals: 1 | 2 | undefined;
  readonly sensitivity: Sensitivity | undefined;
  readonly outcome: "APPROVED" | "REJECTED" | undefined;
  readonly decidedFencingEpoch: number | undefined;
}

export interface DecisionRecord {
  readonly seq: number;
  readonly runId: string;
  readonly decisionId: string;
  readonly kind: DecisionKind;
  readonly reviewerId: string;
  readonly identityAssurance: "HOST_ASSERTED";
  readonly reason: string | undefined;
  readonly applied: boolean;
  readonly disposition: Disposition;
  readonly stateBefore: RunState;
  readonly stateAfter: RunState;
}

export interface ClaimRecord {
  readonly runId: string;
  readonly workerId: string;
  readonly fencingEpoch: number;
  readonly leaseExpiresAt: Date;
  readonly released: boolean;
}

export interface OutboxRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly runId: string;
  readonly kind: "RUN_APPROVED_DECIDED" | "RUN_REJECTED";
  readonly payload: unknown;
  readonly status: "PENDING" | "DISPATCHED";
  readonly attempts: number;
}

export interface DecisionResult {
  readonly applied: boolean;
  readonly disposition: Disposition;
  /** A refusal that could not change the run (too late, not requested…): recorded, never silent. */
  readonly lateRefusal: boolean;
  /** `true` when this call found the decision already recorded under the same decisionId (a retry). */
  readonly replay: boolean;
  readonly run: RunRecord;
  readonly outboxEventId: string | undefined;
}

export interface ClaimResult {
  readonly fencingEpoch: number;
  readonly leaseExpiresAt: Date;
  readonly replay: boolean;
}

export interface CompleteResult {
  readonly run: RunRecord;
  readonly outbox: OutboxRecord;
  readonly replay: boolean;
}

const MAX_ID = 200;
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_LEASE_MS = 24 * 60 * 60 * 1000;

function requireId(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID) throw new CoordinatorError("INVALID_INPUT", `${what} must be a string of 1 to ${MAX_ID} characters`);
  return value;
}
function requireLease(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1 || ms > MAX_LEASE_MS) throw new CoordinatorError("INVALID_INPUT", "leaseMs must be an integer between 1 and 86 400 000");
  return ms;
}
function jsonText(value: unknown, what: string): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    text = undefined;
  }
  if (text === undefined || Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) throw new CoordinatorError("INVALID_INPUT", `${what} must be JSON-serializable and at most ${MAX_PAYLOAD_BYTES} bytes`);
  return text;
}

/** The deterministic outbox event id of a run's decision: a retry (or a second worker) computes the same one, and `UNIQUE (event_id)` makes the second insert impossible. */
export function outboxEventId(runId: string, kind: "RUN_APPROVED_DECIDED" | "RUN_REJECTED"): string {
  return `coordinator:v1:${runId}:${kind}`;
}

interface RunRow {
  run_id: string;
  state: RunState;
  version: string;
  required_approvals: number | null;
  sensitivity: Sensitivity | null;
  outcome: "APPROVED" | "REJECTED" | null;
  decided_fencing_epoch: string | null;
}
function toRun(row: RunRow): RunRecord {
  return {
    runId: row.run_id,
    state: row.state,
    version: Number(row.version),
    requiredApprovals: row.required_approvals === null ? undefined : (row.required_approvals as 1 | 2),
    sensitivity: row.sensitivity ?? undefined,
    outcome: row.outcome ?? undefined,
    decidedFencingEpoch: row.decided_fencing_epoch === null ? undefined : Number(row.decided_fencing_epoch),
  };
}
interface DecisionRow {
  seq: string; run_id: string; decision_id: string; kind: DecisionKind; reviewer_id: string; identity_assurance: "HOST_ASSERTED"; reason: string | null;
  applied: boolean; disposition: Disposition; state_before: RunState; state_after: RunState;
}
function toDecision(row: DecisionRow): DecisionRecord {
  return { seq: Number(row.seq), runId: row.run_id, decisionId: row.decision_id, kind: row.kind, reviewerId: row.reviewer_id, identityAssurance: row.identity_assurance, reason: row.reason ?? undefined, applied: row.applied, disposition: row.disposition, stateBefore: row.state_before, stateAfter: row.state_after };
}
interface ClaimRow { run_id: string; worker_id: string; fencing_epoch: string; lease_expires_at: Date; released: boolean; live: boolean }
interface OutboxRow { seq: string; event_id: string; run_id: string; kind: OutboxRecord["kind"]; payload: unknown; status: OutboxRecord["status"]; attempts: number }
function toOutbox(row: OutboxRow): OutboxRecord {
  return { seq: Number(row.seq), eventId: row.event_id, runId: row.run_id, kind: row.kind, payload: row.payload, status: row.status, attempts: row.attempts };
}

export interface CoordinatorStoreOptions {
  readonly schema?: string;
  /** Minimum quorum per sensitivity (default: 1 for ORDINARY, 2 for SENSITIVE). A request may ask for more, never less. */
  readonly approvalPolicy?: ApprovalPolicy;
}

export class CoordinatorStore {
  private readonly S: string;
  private readonly policy: ApprovalPolicy;

  constructor(private readonly pool: Pool, options: CoordinatorStoreOptions = {}) {
    this.S = assertIdentifier(options.schema ?? DEFAULT_COORDINATOR_SCHEMA, "schema name");
    this.policy = options.approvalPolicy ?? DEFAULT_APPROVAL_POLICY;
  }

  // ---- reads (no lock, one statement each) ------------------------------------------------------------------------------------------------------------------------

  async getRun(runId: string): Promise<RunRecord | undefined> {
    const r = await this.pool.query<RunRow>(`SELECT * FROM ${this.S}.runs WHERE run_id = $1`, [requireId(runId, "runId")]);
    return r.rows[0] === undefined ? undefined : toRun(r.rows[0]);
  }
  async listDecisions(runId: string): Promise<DecisionRecord[]> {
    const r = await this.pool.query<DecisionRow>(`SELECT * FROM ${this.S}.decisions WHERE run_id = $1 ORDER BY seq`, [requireId(runId, "runId")]);
    return r.rows.map(toDecision);
  }
  async getClaim(runId: string): Promise<ClaimRecord | undefined> {
    const r = await this.pool.query<ClaimRow>(`SELECT * FROM ${this.S}.claims WHERE run_id = $1`, [requireId(runId, "runId")]);
    const row = r.rows[0];
    return row === undefined ? undefined : { runId: row.run_id, workerId: row.worker_id, fencingEpoch: Number(row.fencing_epoch), leaseExpiresAt: row.lease_expires_at, released: row.released };
  }
  async getOutbox(runId: string): Promise<OutboxRecord | undefined> {
    const r = await this.pool.query<OutboxRow>(`SELECT * FROM ${this.S}.outbox WHERE run_id = $1`, [requireId(runId, "runId")]);
    return r.rows[0] === undefined ? undefined : toOutbox(r.rows[0]);
  }
  async listPendingOutbox(limit = 100): Promise<OutboxRecord[]> {
    const r = await this.pool.query<OutboxRow>(`SELECT * FROM ${this.S}.outbox WHERE status = 'PENDING' ORDER BY seq LIMIT $1`, [Math.max(1, Math.min(limit, 1000))]);
    return r.rows.map(toOutbox);
  }

  // ---- transitions ------------------------------------------------------------------------------------------------------------------------------------------------

  /** PENDING run. Idempotent: an existing run is returned unchanged, whatever its state. */
  async createRun(runId: string): Promise<{ run: RunRecord; created: boolean }> {
    requireId(runId, "runId");
    return this.tx(async (c) => {
      const inserted = await c.query<RunRow>(`INSERT INTO ${this.S}.runs (run_id, state) VALUES ($1, 'PENDING') ON CONFLICT (run_id) DO NOTHING RETURNING *`, [runId]);
      if (inserted.rows[0] !== undefined) return { run: toRun(inserted.rows[0]), created: true };
      return { run: await this.lockRun(c, runId), created: false };
    });
  }

  /** PENDING -> AWAITING_APPROVAL, setting the (immutable) approval policy. A retry with the same policy returns the run unchanged. */
  async requestApproval(input: { runId: string; sensitivity: Sensitivity; requiredApprovals?: 1 | 2; expectedVersion?: number }): Promise<{ run: RunRecord; replay: boolean }> {
    const runId = requireId(input.runId, "runId");
    if (input.sensitivity !== "ORDINARY" && input.sensitivity !== "SENSITIVE") throw new CoordinatorError("INVALID_INPUT", "sensitivity must be ORDINARY or SENSITIVE");
    const minimum = this.policy[input.sensitivity];
    const required = input.requiredApprovals ?? minimum;
    if (required !== 1 && required !== 2) throw new CoordinatorError("INVALID_INPUT", "requiredApprovals must be 1 or 2");
    if (required < minimum) throw new CoordinatorError("POLICY_MISMATCH", `a ${input.sensitivity} operation needs at least ${minimum} distinct approver(s); ${required} requested`);
    return this.tx(async (c) => {
      const run = await this.lockRun(c, runId);
      if (run.state !== "PENDING") {
        if (run.state !== "ABORTED" && run.sensitivity === input.sensitivity && run.requiredApprovals === required) return { run, replay: true };
        throw new CoordinatorError("ILLEGAL_TRANSITION", `run ${runId} is ${run.state}${run.sensitivity !== undefined ? ` with policy ${run.sensitivity}/${String(run.requiredApprovals)}` : ""}, approval cannot be requested again with a different policy`);
      }
      this.checkVersion(run, input.expectedVersion);
      const updated = await c.query<RunRow>(
        `UPDATE ${this.S}.runs SET state = 'AWAITING_APPROVAL', version = version + 1, required_approvals = $2, sensitivity = $3 WHERE run_id = $1 AND version = $4 RETURNING *`,
        [runId, required, input.sensitivity, run.version],
      );
      return { run: toRun(this.one(updated.rows, "requestApproval")), replay: false };
    });
  }

  /**
   * Records ONE decision of ONE reviewer (approve, reject or revoke an own approval) and applies it when the policy allows. Always recorded; the result says whether it was
   * applied and why not. `decisionId` is the idempotency key: a retry (after a lost COMMIT acknowledgement) returns the stored outcome with `replay: true`.
   */
  async recordDecision(input: { runId: string; decisionId: string; kind: DecisionKind; reviewerId: string; reason?: string; expectedVersion?: number }): Promise<DecisionResult> {
    const runId = requireId(input.runId, "runId");
    const decisionId = requireId(input.decisionId, "decisionId");
    const reviewerId = requireId(input.reviewerId, "reviewerId");
    if (input.kind !== "APPROVE" && input.kind !== "REJECT" && input.kind !== "REVOKE") throw new CoordinatorError("INVALID_INPUT", "kind must be APPROVE, REJECT or REVOKE");
    if (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 2000)) throw new CoordinatorError("INVALID_INPUT", "reason must be a string of at most 2000 characters");
    const reason = input.reason ?? null;
    return this.tx(async (c) => {
      const run = await this.lockRun(c, runId);
      const prior = await c.query<DecisionRow>(`SELECT * FROM ${this.S}.decisions WHERE run_id = $1 AND decision_id = $2`, [runId, decisionId]);
      if (prior.rows[0] !== undefined) {
        const p = prior.rows[0];
        if (p.kind !== input.kind || p.reviewer_id !== reviewerId || p.reason !== reason) throw new CoordinatorError("DECISION_ID_REUSED", `decisionId ${decisionId} was recorded for a different decision`);
        const outbox = await this.outboxOf(c, runId);
        return { applied: p.applied, disposition: p.disposition, lateRefusal: p.kind === "REJECT" && !p.applied, replay: true, run, outboxEventId: p.kind === "REJECT" && p.applied ? outbox?.eventId : undefined };
      }
      this.checkVersion(run, input.expectedVersion);
      const approvers = await this.activeApprovers(c, runId);
      const outcome = evaluateDecision({ state: run.state, kind: input.kind, requiredApprovals: run.requiredApprovals, activeApprovals: approvers.length, reviewerHasActiveApproval: approvers.includes(reviewerId) });
      await c.query(
        `INSERT INTO ${this.S}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, reason, applied, disposition, state_before, state_after)
         VALUES ($1, $2, $3, $4, 'HOST_ASSERTED', $5, $6, $7, $8, $9)`,
        [runId, decisionId, input.kind, reviewerId, reason, outcome.applied, outcome.disposition, run.state, outcome.nextState],
      );
      let eventId: string | undefined;
      let updatedRun = run;
      if (outcome.applied) {
        if (outcome.nextState === "REJECTED") {
          // The refusal and its outbox event are ONE transition: same transaction, deterministic event id, and the pairing is re-checked by the database at COMMIT.
          eventId = outboxEventId(runId, "RUN_REJECTED");
          const payload = { runId, outcome: "REJECTED", decisionId, rejectedBy: reviewerId, reason: input.reason ?? null, requiredApprovals: run.requiredApprovals, activeApprovers: approvers };
          await c.query(`INSERT INTO ${this.S}.outbox (event_id, run_id, kind, payload) VALUES ($1, $2, 'RUN_REJECTED', $3::jsonb)`, [eventId, runId, jsonText(payload, "payload")]);
          const u = await c.query<RunRow>(`UPDATE ${this.S}.runs SET state = 'REJECTED', outcome = 'REJECTED', version = version + 1 WHERE run_id = $1 AND version = $2 RETURNING *`, [runId, run.version]);
          updatedRun = toRun(this.one(u.rows, "reject"));
        } else {
          const u = await c.query<RunRow>(`UPDATE ${this.S}.runs SET state = $3, version = version + 1 WHERE run_id = $1 AND version = $2 RETURNING *`, [runId, run.version, outcome.nextState]);
          updatedRun = toRun(this.one(u.rows, "decision"));
        }
      }
      return { applied: outcome.applied, disposition: outcome.disposition, lateRefusal: outcome.lateRefusal, replay: false, run: updatedRun, outboxEventId: eventId };
    });
  }

  /** Non-terminal -> ABORTED (no decision event). Idempotent on an already ABORTED run. */
  async abortRun(input: { runId: string; expectedVersion?: number }): Promise<{ run: RunRecord; replay: boolean }> {
    const runId = requireId(input.runId, "runId");
    return this.tx(async (c) => {
      const run = await this.lockRun(c, runId);
      if (run.state === "ABORTED") return { run, replay: true };
      if (run.state === "REJECTED" || run.state === "DECIDED") throw new CoordinatorError("ILLEGAL_TRANSITION", `run ${runId} is ${run.state}: terminal`);
      this.checkVersion(run, input.expectedVersion);
      const u = await c.query<RunRow>(`UPDATE ${this.S}.runs SET state = 'ABORTED', version = version + 1 WHERE run_id = $1 AND version = $2 RETURNING *`, [runId, run.version]);
      return { run: toRun(this.one(u.rows, "abort")), replay: false };
    });
  }

  // ---- claims and fencing ----------------------------------------------------------------------------------------------------------------------------------------

  /**
   * A worker takes the lease on an APPROVED run. The first claim has epoch 1; a claim taken over after expiry or release has the previous epoch + 1. A live lease held by
   * ANOTHER worker is refused (CLAIM_HELD); asking again as the holder returns the same claim (`replay`), so a lost COMMIT acknowledgement converges. `workerId` must therefore be
   * unique per worker PROCESS: two processes sharing an id would share a lease.
   */
  async claimRun(input: { runId: string; workerId: string; leaseMs: number }): Promise<ClaimResult> {
    const runId = requireId(input.runId, "runId");
    const workerId = requireId(input.workerId, "workerId");
    const leaseMs = requireLease(input.leaseMs);
    return this.tx(async (c) => {
      const run = await this.lockRun(c, runId);
      if (run.state !== "APPROVED") throw new CoordinatorError("NOT_CLAIMABLE", `run ${runId} is ${run.state}, only an APPROVED run can be claimed`);
      const existing = await this.lockClaim(c, runId);
      if (existing === undefined) {
        const r = await c.query<ClaimRow>(`INSERT INTO ${this.S}.claims (run_id, worker_id, fencing_epoch, lease_expires_at) VALUES ($1, $2, 1, clock_timestamp() + make_interval(secs => $3 / 1000.0)) RETURNING *, true AS live`, [runId, workerId, leaseMs]);
        return { fencingEpoch: 1, leaseExpiresAt: this.one(r.rows, "claim").lease_expires_at, replay: false };
      }
      if (existing.live) {
        if (existing.worker_id === workerId) return { fencingEpoch: Number(existing.fencing_epoch), leaseExpiresAt: existing.lease_expires_at, replay: true };
        throw new CoordinatorError("CLAIM_HELD", `run ${runId} is claimed by ${existing.worker_id} until ${existing.lease_expires_at.toISOString()}`);
      }
      const r = await c.query<ClaimRow>(
        `UPDATE ${this.S}.claims SET worker_id = $2, fencing_epoch = fencing_epoch + 1, released = false, lease_expires_at = clock_timestamp() + make_interval(secs => $3 / 1000.0) WHERE run_id = $1 AND fencing_epoch = $4 RETURNING *, true AS live`,
        [runId, workerId, leaseMs, existing.fencing_epoch],
      );
      const row = this.one(r.rows, "takeover");
      return { fencingEpoch: Number(row.fencing_epoch), leaseExpiresAt: row.lease_expires_at, replay: false };
    });
  }

  /** Extends the lease of the CURRENT epoch. A stale epoch is STALE_FENCING; a lease that already expired (or was released) cannot be renewed (CLAIM_EXPIRED): someone may be taking it over. */
  async renewClaim(input: { runId: string; workerId: string; fencingEpoch: number; leaseMs: number }): Promise<{ leaseExpiresAt: Date }> {
    const runId = requireId(input.runId, "runId");
    const leaseMs = requireLease(input.leaseMs);
    return this.tx(async (c) => {
      await this.lockRun(c, runId);
      const claim = await this.checkClaim(c, runId, input.workerId, input.fencingEpoch);
      const r = await c.query<ClaimRow>(`UPDATE ${this.S}.claims SET lease_expires_at = clock_timestamp() + make_interval(secs => $2 / 1000.0) WHERE run_id = $1 AND fencing_epoch = $3 RETURNING *, true AS live`, [runId, leaseMs, claim.fencing_epoch]);
      return { leaseExpiresAt: this.one(r.rows, "renew").lease_expires_at };
    });
  }

  /** Gives the lease up. Idempotent for the holder of that epoch. */
  async releaseClaim(input: { runId: string; workerId: string; fencingEpoch: number }): Promise<{ replay: boolean }> {
    const runId = requireId(input.runId, "runId");
    return this.tx(async (c) => {
      await this.lockRun(c, runId);
      const claim = await this.lockClaim(c, runId);
      if (claim === undefined || Number(claim.fencing_epoch) !== input.fencingEpoch || claim.worker_id !== input.workerId) throw new CoordinatorError("STALE_FENCING", `epoch ${String(input.fencingEpoch)} is not the current claim of run ${runId}`);
      if (claim.released) return { replay: true };
      await c.query(`UPDATE ${this.S}.claims SET released = true WHERE run_id = $1 AND fencing_epoch = $2`, [runId, claim.fencing_epoch]);
      return { replay: false };
    });
  }

  /**
   * APPROVED -> DECIDED with its outbox event, under a LIVE claim of the given fencing epoch, in one transaction. The event id is deterministic and the payload is derived from
   * the run and `result` only (not from the worker), so a retry — by the same worker after a lost acknowledgement — finds the same row; a retry with a different `result` is
   * PAYLOAD_MISMATCH and changes nothing. A stale worker (lower epoch, expired or released lease) is refused before anything is written.
   */
  async completeDecision(input: { runId: string; workerId: string; fencingEpoch: number; result?: unknown }): Promise<CompleteResult> {
    const runId = requireId(input.runId, "runId");
    const resultText = jsonText(input.result, "result");
    return this.tx(async (c) => {
      const run = await this.lockRun(c, runId);
      if (run.state === "DECIDED" && run.decidedFencingEpoch === input.fencingEpoch) {
        const stored = await this.outboxOf(c, runId);
        const approvers = await this.activeApprovers(c, runId);
        const expected = this.approvedPayload(runId, run, approvers, resultText);
        const same = await c.query<{ same: boolean }>(`SELECT payload = $2::jsonb AS same FROM ${this.S}.outbox WHERE run_id = $1`, [runId, JSON.stringify(expected)]);
        if (stored === undefined || same.rows[0]?.same !== true) throw new CoordinatorError("PAYLOAD_MISMATCH", `run ${runId} was already decided with a different result`);
        return { run, outbox: stored, replay: true };
      }
      await this.checkClaim(c, runId, input.workerId, input.fencingEpoch);
      if (run.state !== "APPROVED") throw new CoordinatorError("ILLEGAL_TRANSITION", `run ${runId} is ${run.state}, only an APPROVED run can be decided`);
      const approvers = await this.activeApprovers(c, runId);
      const eventId = outboxEventId(runId, "RUN_APPROVED_DECIDED");
      const payload = this.approvedPayload(runId, run, approvers, resultText);
      const o = await c.query<OutboxRow>(`INSERT INTO ${this.S}.outbox (event_id, run_id, kind, payload) VALUES ($1, $2, 'RUN_APPROVED_DECIDED', $3::jsonb) RETURNING *`, [eventId, runId, JSON.stringify(payload)]);
      const u = await c.query<RunRow>(
        `UPDATE ${this.S}.runs SET state = 'DECIDED', outcome = 'APPROVED', decided_fencing_epoch = $3, version = version + 1 WHERE run_id = $1 AND version = $2 RETURNING *`,
        [runId, run.version, input.fencingEpoch],
      );
      return { run: toRun(this.one(u.rows, "complete")), outbox: toOutbox(this.one(o.rows, "outbox")), replay: false };
    });
  }

  // ---- outbox delivery bookkeeping -------------------------------------------------------------------------------------------------------------------------------

  /** Counts a delivery attempt (before sending). */
  async recordOutboxAttempt(eventId: string): Promise<void> {
    await this.pool.query(`UPDATE ${this.S}.outbox SET attempts = attempts + 1 WHERE event_id = $1 AND status = 'PENDING'`, [requireId(eventId, "eventId")]);
  }
  /** Marks an event delivered. Idempotent. Delivery itself is out of scope here (and never exactly-once). */
  async markOutboxDispatched(eventId: string): Promise<void> {
    await this.pool.query(`UPDATE ${this.S}.outbox SET status = 'DISPATCHED', dispatched_at = clock_timestamp() WHERE event_id = $1 AND status = 'PENDING'`, [requireId(eventId, "eventId")]);
  }

  // ---- internals -------------------------------------------------------------------------------------------------------------------------------------------------

  private approvedPayload(runId: string, run: RunRecord, approvers: readonly string[], resultText: string): Record<string, unknown> {
    return { runId, outcome: "APPROVED", requiredApprovals: run.requiredApprovals, approvers: [...approvers], result: JSON.parse(resultText) as unknown };
  }

  private checkVersion(run: RunRecord, expected: number | undefined): void {
    if (expected !== undefined && expected !== run.version) throw new CoordinatorError("VERSION_CONFLICT", `run ${run.runId} is at version ${run.version}, the caller read version ${expected}`);
  }

  private one<T>(rows: readonly T[], what: string): T {
    const row = rows[0];
    if (row === undefined) throw new CoordinatorError("VERSION_CONFLICT", `the conditional update of ${what} matched no row`);
    return row;
  }

  private async lockRun(c: PoolClient, runId: string): Promise<RunRecord> {
    const r = await c.query<RunRow>(`SELECT * FROM ${this.S}.runs WHERE run_id = $1 FOR UPDATE`, [runId]);
    if (r.rows[0] === undefined) throw new CoordinatorError("RUN_NOT_FOUND", `no run ${runId}`);
    return toRun(r.rows[0]);
  }

  /** No FOR UPDATE here on purpose: every operation that reads a claim has ALREADY locked the run row (`lockRun`, always first), and a claim is only ever written by an operation holding that lock — so the run lock serializes the claim too (one lock order, no deadlock). The database triggers re-check the claim rules regardless. */
  private async lockClaim(c: PoolClient, runId: string): Promise<ClaimRow | undefined> {
    const r = await c.query<ClaimRow>(`SELECT *, (NOT released AND lease_expires_at > clock_timestamp()) AS live FROM ${this.S}.claims WHERE run_id = $1`, [runId]);
    return r.rows[0];
  }

  /** The fencing check: the caller must hold the CURRENT epoch, as that worker, with a live lease — read under the claim's row lock, in the same transaction as the write that follows. */
  private async checkClaim(c: PoolClient, runId: string, workerId: string, epoch: number): Promise<ClaimRow> {
    const claim = await this.lockClaim(c, runId);
    if (claim === undefined || Number(claim.fencing_epoch) !== epoch || claim.worker_id !== workerId) {
      throw new CoordinatorError("STALE_FENCING", `fencing epoch ${String(epoch)} (worker ${workerId}) is not the current claim of run ${runId}${claim === undefined ? " (no claim)" : ` (current epoch ${claim.fencing_epoch}, worker ${claim.worker_id})`}`);
    }
    if (!claim.live) throw new CoordinatorError("CLAIM_EXPIRED", `the claim of run ${runId} (epoch ${epoch}) expired or was released`);
    return claim;
  }

  private async activeApprovers(c: PoolClient, runId: string): Promise<string[]> {
    const r = await c.query<{ reviewer_id: string }>(
      `SELECT reviewer_id FROM (SELECT DISTINCT ON (reviewer_id) reviewer_id, kind FROM ${this.S}.decisions WHERE run_id = $1 AND applied AND kind IN ('APPROVE','REVOKE') ORDER BY reviewer_id, seq DESC) latest WHERE kind = 'APPROVE' ORDER BY reviewer_id`,
      [runId],
    );
    return r.rows.map((x) => x.reviewer_id);
  }

  private async outboxOf(c: PoolClient, runId: string): Promise<OutboxRecord | undefined> {
    const r = await c.query<OutboxRow>(`SELECT * FROM ${this.S}.outbox WHERE run_id = $1`, [runId]);
    return r.rows[0] === undefined ? undefined : toOutbox(r.rows[0]);
  }

  /** One READ COMMITTED transaction. An error after COMMIT was sent without a server answer is COMMIT_UNCERTAIN: the write may or may not be durable, and every operation is safe to retry. */
  private async tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const watch = watchClient(client);
    let destroy = false;
    let commitSent = false;
    try {
      await beginReadCommitted(client);
      const result = await work(client);
      commitSent = true;
      await client.query("COMMIT");
      return result;
    } catch (err) {
      destroy = !(await safeRollback(client));
      throw this.classify(err, commitSent);
    } finally {
      watch.stop();
      client.release(destroy || watch.broken() ? true : undefined);
    }
  }

  private classify(err: unknown, commitSent: boolean): unknown {
    if (err instanceof CoordinatorError) return err;
    const code = (err as { code?: unknown }).code;
    // A connection that was lost (class 08, or an administrator/crash shutdown 57P01-57P03) says nothing about COMMIT: it is the same as no answer at all.
    const connectionLost = typeof code === "string" && (code.startsWith("08") || code === "57P01" || code === "57P02" || code === "57P03");
    // Any other SQLSTATE means the server ANSWERED (including a deferred constraint raised by COMMIT itself): the outcome is known, and it is a refusal.
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && !connectionLost) {
      return new CoordinatorError("STORAGE_REJECTED", err instanceof Error ? err.message : String(err), { cause: err });
    }
    if (commitSent) return new CoordinatorError("COMMIT_UNCERTAIN", "the connection was lost after COMMIT was sent: the write may or may not be durable; retry (every operation is retry-safe)", { cause: err });
    return err;
  }
}
