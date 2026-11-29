#!/usr/bin/env node
/**
 * Targeted mutations of the durable coordinator (src/coordinator): every mutant must be killed by the coordinator tests (scripts/mutation-runner.mjs).
 * Needs PostgreSQL (TEST_DATABASE_URL) and a role allowed to CREATE ROLE (the tests create real LOGIN roles to test privileges).
 * Three families: the TypeScript store, the pure approval policy, and the SQL (triggers, constraints, grants) that must hold even against a buggy store.
 */
import { runMutants } from "./mutation-runner.mjs";

const STORE = "src/coordinator/store.ts";
const POLICY = "src/coordinator/policy.ts";
const DDL = "src/coordinator/ddl.ts";
/** [name, file, from, to, expected occurrences] */
const MUTANTS = [
  // ---- the store: fencing, locking, versions, retries
  ["fencing: the epoch and the worker of the claim are not checked", STORE, "if (claim === undefined || Number(claim.fencing_epoch) !== epoch || claim.worker_id !== workerId) {", "if (claim === undefined) {", 1],
  ["fencing: an expired or released lease is accepted", STORE, "    if (!claim.live) throw new CoordinatorError(\"CLAIM_EXPIRED\"", "    if (false as boolean) throw new CoordinatorError(\"CLAIM_EXPIRED\"", 1],
  ["a run row is read without its lock", STORE, "WHERE run_id = $1 FOR UPDATE`, [runId]);\n    if (r.rows[0] === undefined) throw new CoordinatorError(\"RUN_NOT_FOUND\"", "WHERE run_id = $1`, [runId]);\n    if (r.rows[0] === undefined) throw new CoordinatorError(\"RUN_NOT_FOUND\"", 1],
  ["the expected version is ignored", STORE, "    if (expected !== undefined && expected !== run.version) throw", "    if (false as boolean) throw", 1],
  ["a transaction opens a bare BEGIN instead of explicit READ COMMITTED", STORE, "      await beginReadCommitted(client);\n      const result", "      await client.query(\"BEGIN\");\n      const result", 1],
  ["a failure commits instead of rolling back", STORE, "      destroy = !(await safeRollback(client));\n      throw this.classify", "      await client.query(\"COMMIT\").catch(() => undefined);\n      throw this.classify", 1],
  ["a lost COMMIT acknowledgement is reported as a plain error, not as uncertain", STORE, "    if (commitSent) return new CoordinatorError(\"COMMIT_UNCERTAIN\"", "    if (false as boolean) return new CoordinatorError(\"COMMIT_UNCERTAIN\"", 1],
  ["a connection loss is reported as a refusal by the database", STORE, "(code.startsWith(\"08\") || code === \"57P01\" || code === \"57P02\" || code === \"57P03\")", "false", 1],
  ["the holder asking again is refused instead of getting its own claim back", STORE, "if (existing.worker_id === workerId) return {", "if (false as boolean) return {", 1],
  ["a takeover reuses the epoch instead of advancing it", STORE, "SET worker_id = $2, fencing_epoch = fencing_epoch + 1, released = false", "SET worker_id = $2, released = false", 1],
  ["a decision is replayed with a different payload without noticing", STORE, "if (stored === undefined || same.rows[0]?.same !== true) throw", "if (stored === undefined) throw", 1],
  ["the outbox event id is not deterministic", STORE, "  return `coordinator:v1:${runId}:${kind}`;", "  return `coordinator:v1:${runId}:${kind}:${Math.random()}`;", 1],
  ["the decision is completed without its outbox event", STORE, "      const o = await c.query<OutboxRow>(`INSERT INTO ${this.S}.outbox (event_id, run_id, kind, payload) VALUES ($1, $2, 'RUN_APPROVED_DECIDED', $3::jsonb) RETURNING *`, [eventId, runId, JSON.stringify(payload)]);", "      const o = { rows: [{ seq: \"0\", event_id: eventId, run_id: runId, kind: \"RUN_APPROVED_DECIDED\", payload, status: \"PENDING\", attempts: 0 }] } as { rows: OutboxRow[] };", 1],
  ["a decision id reused for another decision is accepted", STORE, "if (p.kind !== input.kind || p.reviewer_id !== reviewerId || p.reason !== reason) throw", "if (false as boolean) throw", 1],
  ["a decision is not recorded when it is not applied", STORE, "      await c.query(\n        `INSERT INTO ${this.S}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, reason, applied, disposition, state_before, state_after)", "      if (outcome.applied) await c.query(\n        `INSERT INTO ${this.S}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, reason, applied, disposition, state_before, state_after)", 1],
  ["the schema name is not validated", DDL, "if (!IDENTIFIER.test(name)) throw", "if (false as boolean) throw", 1],
  // ---- the approval policy (pure)
  ["a refusal after the quorum is ignored", POLICY, "if (kind === \"REJECT\") return { applied: true, disposition: \"APPLIED\", nextState: \"REJECTED\", lateRefusal: false };", "if (kind === \"REJECT\" && state === \"AWAITING_APPROVAL\") return { applied: true, disposition: \"APPLIED\", nextState: \"REJECTED\", lateRefusal: false };", 1],
  ["a late refusal is not flagged", POLICY, "lateRefusal: kind === \"REJECT\" })", "lateRefusal: false })", 1],
  ["the same reviewer counts twice", POLICY, "if (input.reviewerHasActiveApproval) return notApplied(\"NOT_APPLIED:ALREADY_APPROVED\");", "", 1],
  ["the quorum is one too high", POLICY, "nextState: after >= required ? \"APPROVED\" : \"AWAITING_APPROVAL\", lateRefusal: false };\n      }\n      if (!input.reviewerHasActiveApproval)", "nextState: after > required ? \"APPROVED\" : \"AWAITING_APPROVAL\", lateRefusal: false };\n      }\n      if (!input.reviewerHasActiveApproval)", 1],
  ["a revocation below the quorum leaves the run APPROVED", POLICY, "const after = input.activeApprovals - 1;\n      return { applied: true, disposition: \"APPLIED\", nextState: after >= required ? \"APPROVED\" : \"AWAITING_APPROVAL\"", "const after = input.activeApprovals - 1;\n      return { applied: true, disposition: \"APPLIED\", nextState: state", 1],
  // ---- the SQL: what the database refuses even to a buggy store
  ["SQL: the version may skip", DDL, "IF NEW.version <> OLD.version + 1 THEN", "IF false THEN", 1],
  ["SQL: PENDING may jump to APPROVED", DDL, "WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','ABORTED']", "WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','ABORTED','APPROVED']", 1],
  ["SQL: the quorum is not enforced", DDL, "IF (approvals >= NEW.required_approvals) <> (NEW.state IN ('APPROVED','DECIDED')) THEN", "IF false THEN", 1],
  ["SQL: a run may be REJECTED without a recorded refusal", DDL, "IF NEW.state = 'REJECTED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: a run may be DECIDED without a live claim", DDL, "IF NEW.state = 'DECIDED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: the approval policy may change after the request", DDL, "ELSIF NEW.required_approvals IS DISTINCT FROM OLD.required_approvals OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity THEN", "ELSIF false THEN", 1],
  ["SQL: a live claim may be taken over", DDL, "IF NOT (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN", "IF false THEN", 1],
  ["SQL: an expired claim may be renewed", DDL, "IF NEW.lease_expires_at <> OLD.lease_expires_at AND (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN", "IF false THEN", 1],
  ["SQL: decisions may be rewritten", DDL, "CREATE TRIGGER decisions_append_only BEFORE UPDATE OR DELETE ON ${S}.decisions FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();\n", "", 1],
  ["SQL: an outbox event may be rewritten", DDL, "IF NEW.event_id <> OLD.event_id OR NEW.run_id <> OLD.run_id OR NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.created_at <> OLD.created_at THEN", "IF false THEN", 1],
  ["SQL: the run/outbox pairing is not checked at COMMIT", DDL, "CREATE CONSTRAINT TRIGGER runs_outbox_pairing AFTER INSERT OR UPDATE ON ${S}.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();\n", "", 1],
  ["SQL: an outbox event may exist for a run that is not decided", DDL, "CREATE CONSTRAINT TRIGGER outbox_run_pairing AFTER INSERT ON ${S}.outbox DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();\n", "", 1],
  ["SQL: a SENSITIVE run may need a single approver", DDL, "  CHECK (sensitivity IS DISTINCT FROM 'SENSITIVE' OR required_approvals = 2),\n", "", 1],
  ["SQL: an authenticated-looking assurance level is accepted", DDL, "CHECK (identity_assurance = 'HOST_ASSERTED')", "CHECK (identity_assurance IN ('HOST_ASSERTED','AUTHENTICATED'))", 1],
  ["SQL: the table may be truncated", DDL, "CREATE TRIGGER outbox_no_truncate BEFORE TRUNCATE ON ${S}.outbox FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();\n", "", 1],
  ["SQL: a reviewer's approvals are counted per row, not per reviewer", DDL, "SELECT DISTINCT ON (reviewer_id) kind FROM ${S}.decisions", "SELECT kind FROM ${S}.decisions", 1],
  ["grants: the worker may DELETE runs", DDL, "GRANT SELECT, INSERT, UPDATE ON ${S}.runs TO ${W};", "GRANT SELECT, INSERT, UPDATE, DELETE ON ${S}.runs TO ${W};", 1],
  ["grants: the worker may rewrite an outbox payload", DDL, "GRANT SELECT, INSERT ON ${S}.outbox TO ${W};", "GRANT SELECT, INSERT, UPDATE ON ${S}.outbox TO ${W};", 1],
  ["grants: the worker may UPDATE decisions", DDL, "GRANT SELECT, INSERT ON ${S}.decisions TO ${W};", "GRANT SELECT, INSERT, UPDATE ON ${S}.decisions TO ${W};", 1],
  ["grants: the reader may write", DDL, "GRANT SELECT ON ALL TABLES IN SCHEMA ${S} TO ${roles.reader};", "GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA ${S} TO ${roles.reader};", 1],
];

process.exit(runMutants({
  tests: ["tests/coordinator"],
  mutants: MUTANTS,
}));
