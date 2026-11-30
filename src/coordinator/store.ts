/**
 * Durable coordinator store (storage and transitions only).
 *
 * What this is NOT, so that nobody mistakes it: reviewer identities are HOST ASSERTIONS (a string the host passes in; nothing here authenticates a person: no OIDC, no signature), the
 * database roles separate DUTIES but do not identify people, snapshots are not sealed, nothing reconciles an external effect, and the outbox is only written, never delivered. An outbox
 * event is NEVER a proof that Authority authorized anything (see docs/v1/COORDINATOR_STORAGE.md). "Exactly-once" is not claimed: every operation is retry-safe (idempotent or conditional),
 * and an uncertain COMMIT is reported as such.
 *
 * Mechanics. This class is a thin caller: every mutation is ONE call to a SECURITY DEFINER function of the schema (ddl.ts) inside ONE READ COMMITTED transaction, using the pool of the
 * role family that may call it (requester, reviewer, worker, dispatcher). The functions lock the run row, validate and recompute everything; the store sends requests, never facts.
 */
import { createHash, randomBytes } from "node:crypto";
import { DatabaseError, type Pool, type PoolClient, type QueryResultRow } from "pg";
import { beginReadCommitted, safeRollback, watchClient } from "../storage/postgresEventStore.js";
import { ACTION_DIGEST_PATTERN, ACTOR_PATTERN, DEFAULT_COORDINATOR_SCHEMA, LIMITS, NAME_PATTERN, TOKEN_PATTERN, assertIdentifier } from "./ddl.js";
import type { DecisionKind, Disposition, RunState, Sensitivity } from "./policy.js";

export type CoordinatorErrorCode =
  | "INVALID_INPUT" | "RUN_NOT_FOUND" | "RUN_EXISTS" | "NOT_REQUESTER" | "ILLEGAL_TRANSITION" | "POLICY_MISMATCH" | "VERSION_CONFLICT" | "NOT_CLAIMABLE" | "CLAIM_HELD"
  | "STALE_FENCING" | "CLAIM_EXPIRED" | "DECISION_ID_REUSED" | "DECISION_LIMIT" | "PAYLOAD_MISMATCH" | "ACTION_MISMATCH" | "BLOCKED_BY_LATE_SIGNAL" | "EVENT_NOT_FOUND" | "NO_ATTEMPT"
  | "LOCK_TIMEOUT" | "STATEMENT_TIMEOUT" | "CLIENT_TIMEOUT" | "STORAGE_REJECTED" | "COMMIT_UNCERTAIN";

/** Messages are deliberately generic: no identifier, holder or epoch of another party is ever put in an error message (it may be forwarded to a client). The raw database error stays in `cause`. */
export class CoordinatorError extends Error {
  constructor(readonly code: CoordinatorErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "CoordinatorError";
  }
}

export interface RunRecord {
  readonly runId: string;
  readonly requestedBy: string;
  readonly state: RunState;
  readonly version: number;
  readonly requiredApprovals: 1 | 2 | undefined;
  readonly sensitivity: Sensitivity | undefined;
  /** sha-256 (hex) of the action the approvers are asked about; fixed when approval is requested. */
  readonly actionDigest: string | undefined;
  readonly outcome: "APPROVED" | "REJECTED" | undefined;
  readonly decidedFencingEpoch: number | undefined;
  /** Refusals that arrived AFTER the decision, rows or not (a latch: monotonic, never subject to a row budget). */
  readonly lateRefusalCount: number;
  /** Revocations by an approver that arrived AFTER the decision (same latch). */
  readonly lateRevocationCount: number;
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
export type OutboxKind = "RUN_APPROVED_DECIDED" | "RUN_REJECTED" | "RUN_LATE_REFUSAL" | "RUN_LATE_REVOCATION";
export interface OutboxRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly runId: string;
  readonly kind: OutboxKind;
  readonly payload: unknown;
  readonly status: "PENDING" | "DISPATCHED";
  readonly attempts: number;
}
export interface DecisionResult {
  readonly applied: boolean;
  readonly disposition: Disposition;
  /** A refusal that could not change the run: recorded, never silent. */
  readonly lateRefusal: boolean;
  /** `true` when this call found the decision already recorded under the same decisionId (a retry). */
  readonly replay: boolean;
  readonly run: Pick<RunRecord, "state" | "version">;
  readonly outboxEventId: string | undefined;
}
export interface ClaimResult { readonly fencingEpoch: number; readonly leaseExpiresAt: Date; readonly replay: boolean }
export interface CompleteResult { readonly state: RunState; readonly version: number; readonly outbox: { readonly eventId: string; readonly seq: number; readonly payload: unknown }; readonly replay: boolean }

/** The identity of one claim attempt of one worker process: a worker id plus a secret token that only that process knows (generate it with `newClaimToken()` and keep it for retries). */
export interface ClaimIdentity { readonly runId: string; readonly workerId: string; readonly claimToken: string }

/** 256 random bits, URL-safe (43 characters). The token is a BEARER SECRET: keep it in the worker process and reuse it only for retries of the same claim. */
export function newClaimToken(): string {
  return randomBytes(32).toString("base64url");
}
function claimToken(token: unknown): string {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) throw new CoordinatorError("INVALID_INPUT", "claimToken must be 43-128 URL-safe characters (use newClaimToken())");
  return token;
}
/** The digest that fixes WHICH action the approvers are asked about: sha-256 (lowercase hex) of the exact UTF-8 bytes of the host's own serialization of the action. */
export function actionDigestOf(action: string): string {
  return createHash("sha256").update(action, "utf8").digest("hex");
}

/**
 * Strict JSON for the opaque `result`: only null, booleans, finite numbers, strings (no NUL, no lone surrogate), arrays and plain objects, at most 64 levels deep and `maxClientResultBytes`
 * once serialized. Anything else (undefined inside a structure, BigInt, NaN, Infinity, functions, symbols, Date, Map, Set, class instances, cycles) is INVALID_INPUT instead of being silently
 * rewritten, so two different values can never compare equal on replay. A top-level `undefined` means "no result" (null).
 */
function strictJson(value: unknown): string {
  const seen = new Set<object>();
  const fail = (why: string): never => { throw new CoordinatorError("INVALID_INPUT", `result is not strict JSON: ${why}`); };
  const walk = (v: unknown, depth: number): void => {
    if (depth > 64) fail("nested too deeply");
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "number") { if (!Number.isFinite(v)) fail("non-finite number"); return; }
    if (typeof v === "string") { if (v.includes("\u0000") || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(v)) fail("a string with NUL or a lone surrogate"); return; }
    if (Array.isArray(v)) { if (seen.has(v)) fail("cycle"); seen.add(v); for (const x of v) walk(x, depth + 1); seen.delete(v); return; }
    if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      if (seen.has(v)) fail("cycle");
      seen.add(v);
      for (const [k, x] of Object.entries(v)) { walk(k, depth + 1); walk(x, depth + 1); }
      seen.delete(v);
      return;
    }
    fail(`unsupported value of type ${typeof v}`);
  };
  const root = value === undefined ? null : value;
  walk(root, 0);
  const text = JSON.stringify(root);
  if (Buffer.byteLength(text) > LIMITS.maxClientResultBytes) throw new CoordinatorError("INVALID_INPUT", `result must be at most ${LIMITS.maxClientResultBytes} bytes of JSON`);
  return text;
}

interface RunRow { run_id: string; requested_by: string; state: RunState; version: string; required_approvals: number | null; sensitivity: Sensitivity | null; action_digest: string | null; outcome: "APPROVED" | "REJECTED" | null; decided_fencing_epoch: string | null; late_refusal_count: number; late_revocation_count: number }
function toRun(row: RunRow): RunRecord {
  return { runId: row.run_id, requestedBy: row.requested_by, state: row.state, version: Number(row.version), requiredApprovals: row.required_approvals === null ? undefined : (row.required_approvals as 1 | 2), sensitivity: row.sensitivity ?? undefined, actionDigest: row.action_digest ?? undefined, outcome: row.outcome ?? undefined, decidedFencingEpoch: row.decided_fencing_epoch === null ? undefined : Number(row.decided_fencing_epoch), lateRefusalCount: row.late_refusal_count, lateRevocationCount: row.late_revocation_count };
}
interface DecisionRow { seq: string; run_id: string; decision_id: string; kind: DecisionKind; reviewer_id: string; identity_assurance: "HOST_ASSERTED"; reason: string | null; applied: boolean; disposition: Disposition; state_before: RunState; state_after: RunState }
interface OutboxRow { seq: string; event_id: string; run_id: string; kind: OutboxKind; payload: unknown; status: "PENDING" | "DISPATCHED"; attempts: number }
function toOutbox(row: OutboxRow): OutboxRecord {
  return { seq: Number(row.seq), eventId: row.event_id, runId: row.run_id, kind: row.kind, payload: row.payload, status: row.status, attempts: row.attempts };
}

/** One pool per role family: the store never uses a role for something its family may not do. */
export interface CoordinatorPools {
  readonly requester: Pool;
  readonly reviewer: Pool;
  readonly worker: Pool;
  readonly dispatcher: Pool;
  readonly reader: Pool;
}
export interface CoordinatorTimeouts {
  /** Longest wait for a row lock before the call fails with LOCK_TIMEOUT (retryable). Default 5 s. */
  readonly lockTimeoutMs?: number;
  /** Longest any statement may run. Default 15 s. */
  readonly statementTimeoutMs?: number;
  /** A transaction left idle (a stalled caller) is terminated by the server after this long. Default 30 s. */
  readonly idleInTransactionTimeoutMs?: number;
  /**
   * Client-side deadline of a whole call (connect, transaction, COMMIT). The server-side timeouts cannot help when the network black-holes an answer: after this long the connection is
   * destroyed and the call fails with CLIENT_TIMEOUT, or with COMMIT_UNCERTAIN if COMMIT had been sent. Default 30 s.
   */
  readonly callTimeoutMs?: number;
}
export interface CoordinatorStoreOptions {
  readonly schema?: string;
  readonly timeouts?: CoordinatorTimeouts;
}

type Family = keyof CoordinatorPools;

export class CoordinatorStore {
  private readonly S: string;
  private readonly settings: string;
  private readonly callTimeoutMs: number;

  constructor(private readonly pools: CoordinatorPools, options: CoordinatorStoreOptions = {}) {
    this.S = assertIdentifier(options.schema ?? DEFAULT_COORDINATOR_SCHEMA, "schema name");
    const t = options.timeouts ?? {};
    const ms = (v: number | undefined, d: number): number => { const n = v ?? d; if (!Number.isInteger(n) || n < 1 || n > 600_000) throw new Error("timeouts must be integers between 1 and 600000 ms"); return n; };
    this.callTimeoutMs = ms(t.callTimeoutMs, 30_000);
    // DISCARD TEMP first: a session that was handed a temporary table named like a type (any role may create one) must not be able to break the functions for the next caller of the same connection.
    this.settings = `DISCARD TEMP; SET LOCAL lock_timeout = ${ms(t.lockTimeoutMs, 5_000)}; SET LOCAL statement_timeout = ${ms(t.statementTimeoutMs, 15_000)}; SET LOCAL idle_in_transaction_session_timeout = ${ms(t.idleInTransactionTimeoutMs, 30_000)}`;
  }

  // ---- reads (reader role; no lock, one statement each) --------------------------------------------------------------------------------------------------------

  async getRun(runId: string): Promise<RunRecord | undefined> {
    const r = await this.pools.reader.query<RunRow>(`SELECT * FROM ${this.S}.runs WHERE run_id = $1`, [str(runId, "runId")]);
    return r.rows[0] === undefined ? undefined : toRun(r.rows[0]);
  }
  async listDecisions(runId: string): Promise<DecisionRecord[]> {
    const r = await this.pools.reader.query<DecisionRow>(`SELECT * FROM ${this.S}.decisions WHERE run_id = $1 ORDER BY seq`, [str(runId, "runId")]);
    return r.rows.map((x) => ({ seq: Number(x.seq), runId: x.run_id, decisionId: x.decision_id, kind: x.kind, reviewerId: x.reviewer_id, identityAssurance: x.identity_assurance, reason: x.reason ?? undefined, applied: x.applied, disposition: x.disposition, stateBefore: x.state_before, stateAfter: x.state_after }));
  }
  async getClaim(runId: string): Promise<ClaimRecord | undefined> {
    const r = await this.pools.reader.query<{ run_id: string; worker_id: string; fencing_epoch: string; lease_expires_at: Date; released: boolean }>(`SELECT run_id, worker_id, fencing_epoch, lease_expires_at, released FROM ${this.S}.claims WHERE run_id = $1`, [str(runId, "runId")]);
    const row = r.rows[0];
    return row === undefined ? undefined : { runId: row.run_id, workerId: row.worker_id, fencingEpoch: Number(row.fencing_epoch), leaseExpiresAt: row.lease_expires_at, released: row.released };
  }
  /**
   * What a dispatcher MUST read, again, right before it acts on a decision (it is not a lock: the answer can be stale one instant later — see the limits in COORDINATOR_STORAGE.md). `blocked`
   * is true when the run is not DECIDED/APPROVED, or when any refusal or approver revocation arrived after the decision — whether or not the log still had room to store it as a row.
   * Absence of a run is blocked too: an unknown run authorizes nothing.
   */
  async dispatchGate(runId: string): Promise<{ blocked: boolean; reason: "OK" | "NO_SUCH_RUN" | "NOT_DECIDED_APPROVED" | "LATE_REFUSAL" | "LATE_REVOCATION"; run: RunRecord | undefined }> {
    const run = await this.getRun(runId);
    if (run === undefined) return { blocked: true, reason: "NO_SUCH_RUN", run };
    if (run.state !== "DECIDED" || run.outcome !== "APPROVED") return { blocked: true, reason: "NOT_DECIDED_APPROVED", run };
    if (run.lateRefusalCount > 0) return { blocked: true, reason: "LATE_REFUSAL", run };
    if (run.lateRevocationCount > 0) return { blocked: true, reason: "LATE_REVOCATION", run };
    return { blocked: false, reason: "OK", run };
  }
  /** The decision event of a run (RUN_APPROVED_DECIDED or RUN_REJECTED). Late refusals are listed by `listOutbox`. */
  async getOutbox(runId: string): Promise<OutboxRecord | undefined> {
    const r = await this.pools.reader.query<OutboxRow>(`SELECT * FROM ${this.S}.outbox WHERE run_id = $1 AND kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED')`, [str(runId, "runId")]);
    return r.rows[0] === undefined ? undefined : toOutbox(r.rows[0]);
  }
  async listOutbox(runId: string): Promise<OutboxRecord[]> {
    const r = await this.pools.reader.query<OutboxRow>(`SELECT * FROM ${this.S}.outbox WHERE run_id = $1 ORDER BY seq`, [str(runId, "runId")]);
    return r.rows.map(toOutbox);
  }
  async listPendingOutbox(limit = 100): Promise<OutboxRecord[]> {
    const r = await this.pools.reader.query<OutboxRow>(`SELECT * FROM ${this.S}.outbox WHERE status = 'PENDING' ORDER BY seq LIMIT $1`, [Math.max(1, Math.min(limit, 1000))]);
    return r.rows.map(toOutbox);
  }

  // ---- requester family --------------------------------------------------------------------------------------------------------------------------------------

  /** PENDING run owned by `requestedBy`. Idempotent for the same requester; another requester gets RUN_EXISTS. */
  async createRun(input: { runId: string; requestedBy: string }): Promise<{ run: { state: RunState; version: number }; created: boolean }> {
    const row = await this.call<{ out_state: RunState; out_version: string; out_created: boolean }>("requester", `SELECT * FROM ${this.S}.create_run($1, $2)`, [str(input.runId, "runId"), str(input.requestedBy, "requestedBy")]);
    return { run: { state: row.out_state, version: Number(row.out_version) }, created: row.out_created };
  }

  /**
   * PENDING -> AWAITING_APPROVAL, setting the (immutable) approval policy and the digest of the ACTION the approvers are asked about. Only the run's requester. A retry with the same request
   * returns the run unchanged WITH ITS CURRENT STATE (a late retry may find the run already aborted or rejected: read `run.state`).
   */
  async requestApproval(input: { runId: string; actor: string; sensitivity: Sensitivity; actionDigest: string; requiredApprovals?: 1 | 2; expectedVersion?: number }): Promise<{ run: { state: RunState; version: number; requiredApprovals: 1 | 2; sensitivity: Sensitivity }; replay: boolean }> {
    if (typeof input.actionDigest !== "string" || !ACTION_DIGEST_PATTERN.test(input.actionDigest)) throw new CoordinatorError("INVALID_INPUT", "actionDigest must be a lowercase sha-256 hex digest (see actionDigestOf)");
    const row = await this.call<{ out_state: RunState; out_version: string; out_required: number; out_sensitivity: Sensitivity; out_replay: boolean }>("requester",
      `SELECT * FROM ${this.S}.request_approval($1, $2, $3, $4, $5, $6)`, [str(input.runId, "runId"), str(input.actor, "actor"), input.sensitivity, input.requiredApprovals ?? null, version(input.expectedVersion), input.actionDigest]);
    return { run: { state: row.out_state, version: Number(row.out_version), requiredApprovals: row.out_required as 1 | 2, sensitivity: row.out_sensitivity }, replay: row.out_replay };
  }

  /** Non-terminal -> ABORTED, with who and why. Only the run's requester. Idempotent on an already ABORTED run. */
  async abortRun(input: { runId: string; actor: string; reason?: string; expectedVersion?: number }): Promise<{ run: { state: RunState; version: number }; replay: boolean }> {
    const row = await this.call<{ out_state: RunState; out_version: string; out_replay: boolean }>("requester", `SELECT * FROM ${this.S}.abort_run($1, $2, $3, $4)`,
      [str(input.runId, "runId"), str(input.actor, "actor"), input.reason ?? null, version(input.expectedVersion)]);
    return { run: { state: row.out_state, version: Number(row.out_version) }, replay: row.out_replay };
  }

  // ---- reviewer family ----------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Records ONE decision of ONE reviewer (approve, reject or revoke an own approval) and applies it when the policy allows (the database decides). Always recorded; the result says
   * whether it was applied and why not. `decisionId` is the idempotency key: a retry (after a lost COMMIT acknowledgement) returns the stored outcome with `replay: true`.
   * `reviewerId` is a HOST ASSERTION: nothing here authenticates it.
   */
  async recordDecision(input: { runId: string; decisionId: string; kind: DecisionKind; reviewerId: string; reason?: string; expectedVersion?: number }): Promise<DecisionResult> {
    const row = await this.call<{ out_applied: boolean; out_disposition: Disposition; out_late_refusal: boolean; out_replay: boolean; out_state: RunState; out_version: string; out_event_id: string | null }>("reviewer",
      `SELECT * FROM ${this.S}.record_decision($1, $2, $3, $4, $5, $6)`, [str(input.runId, "runId"), str(input.decisionId, "decisionId"), input.kind, str(input.reviewerId, "reviewerId"), input.reason ?? null, version(input.expectedVersion)]);
    return { applied: row.out_applied, disposition: row.out_disposition, lateRefusal: row.out_late_refusal, replay: row.out_replay, run: { state: row.out_state, version: Number(row.out_version) }, outboxEventId: row.out_event_id ?? undefined };
  }

  // ---- worker family --------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * A worker takes the lease on an APPROVED run: epoch 1, or the previous epoch + 1 after expiry or release. A live lease of another holder is refused (CLAIM_HELD). The holder is
   * the pair (workerId, secret claimToken): asking again with the SAME pair returns the same claim (a lost acknowledgement converges), while a second process that merely shares the
   * workerId, without the token, is refused.
   */
  async claimRun(input: ClaimIdentity & { leaseMs: number }): Promise<ClaimResult> {
    const row = await this.call<{ out_epoch: string; out_lease: Date; out_replay: boolean }>("worker", `SELECT * FROM ${this.S}.claim_run($1, $2, $3, $4)`, [str(input.runId, "runId"), str(input.workerId, "workerId"), claimToken(input.claimToken), lease(input.leaseMs)]);
    return { fencingEpoch: Number(row.out_epoch), leaseExpiresAt: row.out_lease, replay: row.out_replay };
  }

  /** Extends the lease of the CURRENT epoch (never shortens it), only while the run is still APPROVED. A stale epoch is STALE_FENCING; an expired or released lease is CLAIM_EXPIRED. */
  async renewClaim(input: ClaimIdentity & { fencingEpoch: number; leaseMs: number }): Promise<{ leaseExpiresAt: Date }> {
    const row = await this.call<{ out_lease: Date }>("worker", `SELECT * FROM ${this.S}.renew_claim($1, $2, $3, $4, $5)`, [str(input.runId, "runId"), str(input.workerId, "workerId"), epoch(input.fencingEpoch), claimToken(input.claimToken), lease(input.leaseMs)]);
    return { leaseExpiresAt: row.out_lease };
  }

  /** Gives the lease up. Idempotent for the holder of that epoch; once someone else holds a newer epoch the answer is STALE_FENCING (you hold nothing). */
  async releaseClaim(input: ClaimIdentity & { fencingEpoch: number }): Promise<{ replay: boolean }> {
    const row = await this.call<{ out_replay: boolean }>("worker", `SELECT * FROM ${this.S}.release_claim($1, $2, $3, $4)`, [str(input.runId, "runId"), str(input.workerId, "workerId"), epoch(input.fencingEpoch), claimToken(input.claimToken)]);
    return { replay: row.out_replay };
  }

  /**
   * APPROVED -> DECIDED with its outbox event, under a LIVE claim of the given epoch, worker and token, in one transaction. `action` is the exact text whose sha-256 was fixed when approval was
   * requested: the database refuses any other (ACTION_MISMATCH), so a worker cannot decide a run with an action other than the one the approvers were asked about (it does NOT prove they saw it).
   * The payload is BUILT BY THE DATABASE from the run's own records plus `result` (opaque host JSON, never an authorization). A retry by the same holder with the same action and result finds the
   * same row; another result is PAYLOAD_MISMATCH.
   */
  async completeDecision(input: ClaimIdentity & { fencingEpoch: number; action: string; result?: unknown }): Promise<CompleteResult> {
    if (typeof input.action !== "string" || Buffer.byteLength(input.action) > LIMITS.maxPayloadBytes) throw new CoordinatorError("INVALID_INPUT", `action must be a string of at most ${LIMITS.maxPayloadBytes} bytes`);
    const json = strictJson(input.result);
    const row = await this.call<{ out_state: RunState; out_version: string; out_event_id: string; out_seq: string; out_payload: unknown; out_replay: boolean }>("worker",
      `SELECT * FROM ${this.S}.complete_decision($1, $2, $3, $4, $5, $6::jsonb)`, [str(input.runId, "runId"), str(input.workerId, "workerId"), epoch(input.fencingEpoch), claimToken(input.claimToken), input.action, json]);
    return { state: row.out_state, version: Number(row.out_version), outbox: { eventId: row.out_event_id, seq: Number(row.out_seq), payload: row.out_payload }, replay: row.out_replay };
  }

  // ---- dispatcher family ----------------------------------------------------------------------------------------------------------------------------------------

  /** Counts a delivery attempt (before sending); a counter, at-least-once by nature. Returns the new count. */
  async recordOutboxAttempt(eventId: string): Promise<number> {
    const row = await this.call<{ outbox_record_attempt: number }>("dispatcher", `SELECT ${this.S}.outbox_record_attempt($1) AS outbox_record_attempt`, [str(eventId, "eventId")]);
    return row.outbox_record_attempt;
  }
  /** Marks an event delivered (needs at least one recorded attempt). Idempotent; an unknown event is EVENT_NOT_FOUND. Delivery itself is out of scope here (and never exactly-once). */
  async markOutboxDispatched(eventId: string): Promise<{ replay: boolean }> {
    const row = await this.call<{ outbox_mark_dispatched: boolean }>("dispatcher", `SELECT ${this.S}.outbox_mark_dispatched($1) AS outbox_mark_dispatched`, [str(eventId, "eventId")]);
    return { replay: row.outbox_mark_dispatched };
  }

  // ---- internals -------------------------------------------------------------------------------------------------------------------------------------------------

  private async call<T extends QueryResultRow>(family: Family, sql: string, params: unknown[]): Promise<T> {
    return this.tx(family, async (c) => {
      const r = await c.query<T>(sql, params);
      const row = r.rows[0];
      if (row === undefined) throw new CoordinatorError("STORAGE_REJECTED", "the function returned nothing");
      return row;
    });
  }

  /**
   * One READ COMMITTED transaction with the server-side timeouts and a client-side deadline. An error after COMMIT was sent without a server answer is COMMIT_UNCERTAIN: the write may or may not be
   * durable, and every operation is safe to retry. When the deadline passes the connection is destroyed (never rolled back through: the rollback would queue behind the hung call).
   */
  private async tx<T>(family: Family, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pools[family].connect();
    const watch = watchClient(client);
    let destroy = false;
    let commitSent = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const body = (async (): Promise<T> => {
        await beginReadCommitted(client);
        await client.query(this.settings);
        const result = await work(client);
        commitSent = true;
        await client.query("COMMIT");
        return result;
      })();
      body.catch(() => undefined); // if the deadline wins, the late outcome of `body` must not become an unhandled rejection
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(new CoordinatorError(commitSent ? "COMMIT_UNCERTAIN" : "CLIENT_TIMEOUT", commitSent ? "no answer to COMMIT before the deadline: the write may or may not be durable; retry (every operation is retry-safe)" : "no answer before the deadline; nothing was committed")); }, this.callTimeoutMs);
      });
      return await Promise.race([body, deadline]);
    } catch (err) {
      if (timedOut) destroy = true;
      else destroy = !(await safeRollback(client));
      throw classify(err, commitSent);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      watch.stop();
      client.release(destroy || watch.broken() ? true : undefined);
    }
  }
}

/** Identifier checks, repeated on the client so that a bad id fails fast and never reaches the wire (the database validates again, and never normalizes). */
const ACTOR_FIELDS = new Set(["requestedBy", "actor", "reviewerId"]);
function str(value: unknown, what: string): string {
  if (typeof value !== "string") throw new CoordinatorError("INVALID_INPUT", `${what} must be a string`);
  if (ACTOR_FIELDS.has(what) ? !ACTOR_PATTERN.test(value) : what === "eventId" ? value.length < 1 || value.length > 400 || /[^\x21-\x7e]/.test(value) : !NAME_PATTERN.test(value)) {
    throw new CoordinatorError("INVALID_INPUT", `${what} is not a valid ${ACTOR_FIELDS.has(what) ? "canonical (lowercase ASCII) actor id" : "identifier"}`);
  }
  return value;
}
function version(v: number | undefined): number | null {
  if (v === undefined) return null;
  if (!Number.isSafeInteger(v) || v < 0) throw new CoordinatorError("INVALID_INPUT", "expectedVersion must be a non-negative integer");
  return v;
}
function epoch(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new CoordinatorError("INVALID_INPUT", "fencingEpoch must be a positive integer");
  return v;
}
function lease(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < LIMITS.minLeaseMs || v > LIMITS.maxLeaseMs) throw new CoordinatorError("INVALID_INPUT", `leaseMs must be an integer between ${LIMITS.minLeaseMs} and ${LIMITS.maxLeaseMs}`);
  return v;
}

const DOMAIN_CODES = new Set<CoordinatorErrorCode>(["INVALID_INPUT", "RUN_NOT_FOUND", "RUN_EXISTS", "NOT_REQUESTER", "ILLEGAL_TRANSITION", "POLICY_MISMATCH", "VERSION_CONFLICT", "NOT_CLAIMABLE", "CLAIM_HELD", "STALE_FENCING", "CLAIM_EXPIRED", "DECISION_ID_REUSED", "DECISION_LIMIT", "PAYLOAD_MISMATCH", "ACTION_MISMATCH", "BLOCKED_BY_LATE_SIGNAL", "EVENT_NOT_FOUND", "NO_ATTEMPT"]);
const CONNECTION_LOST = (code: string): boolean => code.startsWith("08") || code === "57P01" || code === "57P02" || code === "57P03";

/**
 * Error classification. ONLY an error object that the pg driver built from a message of the SERVER (a DatabaseError) is an answer; anything else — a Node transport error such as EPIPE or
 * ECONNRESET (whose 5-character code looks like an SQLSTATE and is not one), a timeout of the client, a plain Error — is NOT an answer, so after COMMIT was sent it is COMMIT_UNCERTAIN.
 * A DatabaseError of class 08 or 57P01-03 (connection lost, administrator shutdown) says nothing about COMMIT either. Exported for tests.
 */
export function classify(err: unknown, commitSent: boolean): unknown {
  if (err instanceof CoordinatorError) return err;
  if (err instanceof DatabaseError && typeof err.code === "string" && !CONNECTION_LOST(err.code)) {
    if (err.code === "CR001") {
      const code = err.detail as CoordinatorErrorCode | undefined;
      return code !== undefined && DOMAIN_CODES.has(code) ? new CoordinatorError(code, err.message, { cause: err }) : new CoordinatorError("STORAGE_REJECTED", "the database refused the operation", { cause: err });
    }
    if (err.code === "55P03") return new CoordinatorError("LOCK_TIMEOUT", "timed out waiting for the run's lock: retry", { cause: err });
    if (err.code === "57014") return new CoordinatorError("STATEMENT_TIMEOUT", "the statement exceeded its time limit and was cancelled", { cause: err });
    return new CoordinatorError("STORAGE_REJECTED", "the database refused the operation", { cause: err });
  }
  if (commitSent) return new CoordinatorError("COMMIT_UNCERTAIN", "the connection was lost after COMMIT was sent: the write may or may not be durable; retry (every operation is retry-safe)", { cause: err });
  return err;
}
