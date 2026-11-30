#!/usr/bin/env node
/**
 * Targeted mutations of the durable coordinator (src/coordinator): every mutant must be killed by the coordinator tests (scripts/mutation-runner.mjs).
 * Needs PostgreSQL (TEST_DATABASE_URL) and a role allowed to CREATE ROLE (the tests create a dedicated owner and five real LOGIN roles to test privileges).
 * Four families: the TypeScript store (classification of errors, transactions, timeouts, tokens), the pure reference policy, the SQL functions (the authority), and the SQL structure
 * (triggers, constraints, grants) that must hold even against a mistake of the owner side.
 */
import { runMutants } from "./mutation-runner.mjs";

const STORE = "src/coordinator/store.ts";
const POLICY = "src/coordinator/policy.ts";
const DDL = "src/coordinator/ddl.ts";
const IDS = "src/coordinator/ids.ts";
const SIGN = "SECURITY DEFINER SET search_path = '' AS $f$";
/** [name, file, from, to, expected occurrences] */
const MUTANTS = [
  // ---- the store: error classification, transactions, timeouts, tokens
  ["B5: any 5-character `code` (EPIPE, ECONNRESET...) is taken for a server answer", STORE, "if (err instanceof DatabaseError && typeof err.code === \"string\" && !CONNECTION_LOST(err.code)) {", "if (typeof (err as { code?: unknown }).code === \"string\" && !CONNECTION_LOST((err as { code: string }).code)) {", 1],
  ["B5: a lost COMMIT answer is reported as a plain error, not as uncertain", STORE, "  if (commitSent) return new CoordinatorError(\"COMMIT_UNCERTAIN\"", "  if (false as boolean) return new CoordinatorError(\"COMMIT_UNCERTAIN\"", 1],
  ["B5: a connection-class SQLSTATE (08xxx, 57P01-03) is reported as a refusal by the database", STORE, "const CONNECTION_LOST = (code: string): boolean => code.startsWith(\"08\") || code === \"57P01\" || code === \"57P02\" || code === \"57P03\";", "const CONNECTION_LOST = (_code: string): boolean => false;", 1],
  ["a transaction opens a bare BEGIN instead of explicit READ COMMITTED", STORE, "      await beginReadCommitted(client);\n      await client.query(this.settings);", "      await client.query(\"BEGIN\");\n      await client.query(this.settings);", 1],
  ["a failure commits instead of rolling back", STORE, "      destroy = !(await safeRollback(client));\n      throw classify(err, commitSent);", "      await client.query(\"COMMIT\").catch(() => undefined);\n      throw classify(err, commitSent);", 1],
  ["the per-call lock/statement/idle timeouts are not applied", STORE, "      await client.query(this.settings);\n", "", 1],
  ["a lock timeout is reported as a generic refusal", STORE, "    if (err.code === \"55P03\") return new CoordinatorError(\"LOCK_TIMEOUT\"", "    if (false as boolean) return new CoordinatorError(\"LOCK_TIMEOUT\"", 1],
  ["a typed domain error from the database is turned into a generic refusal", STORE, "return code !== undefined && DOMAIN_CODES.has(code) ?", "return false as boolean ?", 1],
  ["the claim token is not part of the hash (every token looks the same)", STORE, "return createHash(\"sha256\").update(token).digest(\"hex\");", "return createHash(\"sha256\").update(\"fixed\").digest(\"hex\");", 1],
  ["the client does not validate identifiers (control characters reach the wire)", STORE, "  if (typeof value !== \"string\") throw new CoordinatorError(\"INVALID_INPUT\", `${what} must be a string`);\n  if (ACTOR_FIELDS", "  if (typeof value !== \"string\") throw new CoordinatorError(\"INVALID_INPUT\", `${what} must be a string`);\n  if (value.length > 0) return value;\n  if (ACTOR_FIELDS", 1],
  ["the schema name is not validated", DDL, "if (!IDENTIFIER.test(name) || name === \"public\" || name.startsWith(\"pg_\")) throw", "if (false as boolean) throw", 1],
  ["a canonical actor id is not lowercased", IDS, "const canonical = raw.normalize(\"NFC\").toLowerCase();", "const canonical = raw.normalize(\"NFC\");", 1],
  // ---- the pure reference policy
  ["model: a refusal after the quorum is ignored", POLICY, "      if (kind === \"REJECT\") return refused;\n      if (kind === \"APPROVE\") {", "      if (kind === \"REJECT\" && state === \"AWAITING_APPROVAL\") return refused;\n      if (kind === \"APPROVE\") {", 1],
  ["model: a refusal on a PENDING run has no effect", POLICY, "return kind === \"REJECT\" ? refused : notApplied(\"NOT_APPLIED:APPROVAL_NOT_REQUESTED\");", "return notApplied(\"NOT_APPLIED:APPROVAL_NOT_REQUESTED\");", 1],
  ["model: a late refusal is not flagged", POLICY, "lateRefusal: kind === \"REJECT\" })", "lateRefusal: false })", 1],
  ["model: the same reviewer counts twice", POLICY, "if (input.reviewerHasActiveApproval) return notApplied(\"NOT_APPLIED:ALREADY_APPROVED\");", "", 1],
  ["model: the requester may approve their own run", POLICY, "if (input.reviewerIsRequester) return notApplied(\"NOT_APPLIED:REQUESTER_CANNOT_APPROVE\");", "", 1],
  ["model: the number of active approvals is unbounded", POLICY, "if (input.activeApprovals >= LIMITS.maxActiveApprovals) return notApplied(\"NOT_APPLIED:APPROVER_LIMIT\");", "", 1],
  ["model: the quorum is one too high", POLICY, "nextState: after >= required ? \"APPROVED\" : \"AWAITING_APPROVAL\", lateRefusal: false };\n      }\n      if (!input.reviewerHasActiveApproval)", "nextState: after > required ? \"APPROVED\" : \"AWAITING_APPROVAL\", lateRefusal: false };\n      }\n      if (!input.reviewerHasActiveApproval)", 1],
  ["model: a revocation below the quorum leaves the run APPROVED", POLICY, "const after = input.activeApprovals - 1;\n      return { applied: true, disposition: \"APPLIED\", nextState: after >= required ? \"APPROVED\" : \"AWAITING_APPROVAL\"", "const after = input.activeApprovals - 1;\n      return { applied: true, disposition: \"APPLIED\", nextState: state", 1],
  // ---- the SQL functions (the authority)
  ["SQL: the requester may approve their own run", DDL, "    IF p_reviewer = r.requested_by THEN v_disp := 'NOT_APPLIED:REQUESTER_CANNOT_APPROVE';", "    IF false THEN v_disp := 'NOT_APPLIED:REQUESTER_CANNOT_APPROVE';", 1],
  ["SQL: the number of active approvals is unbounded", DDL, "    ELSIF active >= ${L.maxActiveApprovals} THEN", "    ELSIF false THEN", 1],
  ["SQL: B3 a refusal on a PENDING run is not applied", DDL, "    IF p_kind = 'REJECT' THEN v_applied := true; v_next := 'REJECTED'; ELSE v_disp := 'NOT_APPLIED:APPROVAL_NOT_REQUESTED'; END IF;", "    v_disp := 'NOT_APPLIED:APPROVAL_NOT_REQUESTED';", 1],
  ["SQL: B2 the refusal payload carries the approver list again", DDL, "'requiredApprovals', r.required_approvals, 'stateWhenRefused', r.state, 'activeApprovalCount', active);", "'requiredApprovals', r.required_approvals, 'stateWhenRefused', r.state, 'activeApprovalCount', active, 'approvers', (SELECT coalesce(jsonb_agg(a.id), '[]'::jsonb) FROM ${S}.active_approver_ids(p_run) a(id)));", 1],
  ["SQL: the decision log of a run is unbounded", DDL, "  IF (p_kind <> 'REJECT' AND n >= ${L.maxDecisions}) OR n >= ${L.maxDecisionsWithRefusals} THEN", "  IF false THEN", 1],
  ["SQL: B2 a refusal is subject to the same cap as approvals", DDL, "  IF (p_kind <> 'REJECT' AND n >= ${L.maxDecisions}) OR n >= ${L.maxDecisionsWithRefusals} THEN", "  IF n >= ${L.maxDecisions} THEN", 1],
  ["SQL: B4 a refusal after the decision gets no durable event", DDL, "  ELSIF v_late AND r.state = 'DECIDED' THEN", "  ELSIF false THEN", 1],
  ["SQL: B4 the late-refusal event claims to cancel the effect", DDL, "'decidedFencingEpoch', r.decided_fencing_epoch, 'cancelsEffect', false);", "'decidedFencingEpoch', r.decided_fencing_epoch, 'cancelsEffect', true);", 1],
  ["SQL: a decision id reused for another decision is accepted", DDL, "IF prior.kind <> p_kind OR prior.reviewer_id <> p_reviewer OR prior.reason IS DISTINCT FROM p_reason THEN", "IF false THEN", 1],
  ["SQL: the expected version is ignored (decisions)", DDL, "  IF p_expected IS NOT NULL AND p_expected <> r.version THEN PERFORM ${S}.fail('VERSION_CONFLICT', 'the run changed since it was read'); END IF;\n\n  SELECT count(*) INTO n", "\n  SELECT count(*) INTO n", 1],
  ["SQL: only the requester may request approval is not enforced", DDL, "IF r.requested_by <> p_actor THEN PERFORM ${S}.fail('NOT_REQUESTER'", "IF false THEN PERFORM ${S}.fail('NOT_REQUESTER'", 1],
  ["SQL: the policy minimum is not enforced", DDL, "IF req < minimum THEN PERFORM ${S}.fail('POLICY_MISMATCH'", "IF false THEN PERFORM ${S}.fail('POLICY_MISMATCH'", 1],
  ["SQL: another requester may take over an existing run id", DDL, "IF r.requested_by <> p_requester THEN PERFORM ${S}.fail('RUN_EXISTS'", "IF false THEN PERFORM ${S}.fail('RUN_EXISTS'", 1],
  ["SQL: a claim retry by a process that only shares the worker id gets the claim", DDL, "IF c.worker_id = p_worker AND c.claim_token_hash = p_token_hash THEN RETURN QUERY", "IF c.worker_id = p_worker THEN RETURN QUERY", 1],
  ["SQL: the claim token is not checked by renew, release and complete", DDL, "IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> p_token_hash THEN", "IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker THEN", 3],
  ["SQL: the fencing epoch is not checked by renew, release and complete", DDL, "IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> p_token_hash THEN", "IF NOT FOUND OR c.worker_id <> p_worker OR c.claim_token_hash <> p_token_hash THEN", 3],
  ["SQL: a claim is renewed although the run can no longer be decided", DDL, "  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'the run is no longer approved: stop working on it'); END IF;\n", "", 1],
  ["SQL: a renewal may shorten the lease", DDL, "SET lease_expires_at = greatest(lease_expires_at, clock_timestamp()", "SET lease_expires_at = least(lease_expires_at, clock_timestamp()", 1],
  ["SQL: the lease duration is unbounded", DDL, "OR p_lease_ms > ${L.maxLeaseMs} THEN", "OR false THEN", 2],
  ["SQL: a decision is completed on an expired or released claim (only the trigger stops it)", DDL, "  IF c.released OR c.lease_expires_at <= clock_timestamp() THEN PERFORM ${S}.fail('CLAIM_EXPIRED', 'the claim expired or was released'); END IF;\n  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only an APPROVED run can be decided');", "  IF false THEN PERFORM ${S}.fail('CLAIM_EXPIRED', 'the claim expired or was released'); END IF;\n  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only an APPROVED run can be decided');", 1],
  ["SQL: a replay of the completion with another result is accepted", DDL, "IF NOT FOUND OR o.payload <> v_payload THEN", "IF NOT FOUND THEN", 1],
  ["SQL: the outbox payload is taken from the caller instead of being built from the run", DDL, "  v_payload := ${S}.approved_payload(p_run, r.required_approvals, p_result);", "  v_payload := coalesce(p_result, 'null'::jsonb);", 1],
  ["SQL: an event is dispatched without any attempt", DDL, "IF o.attempts < 1 THEN PERFORM ${S}.fail('NO_ATTEMPT'", "IF false THEN PERFORM ${S}.fail('NO_ATTEMPT'", 1],
  ["SQL: the result size of a completion is unbounded", DDL, "IF octet_length(coalesce(p_result, 'null'::jsonb)::text) > ${L.maxPayloadBytes} THEN", "IF false THEN", 1],
  // ---- the SQL structure: triggers, constraints
  ["SQL: the version may skip", DDL, "IF NEW.version <> OLD.version + 1 THEN", "IF false THEN", 1],
  ["SQL: PENDING may jump to APPROVED", DDL, "WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','REJECTED','ABORTED']", "WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','REJECTED','ABORTED','APPROVED']", 1],
  ["SQL: the quorum is not enforced by the trigger", DDL, "IF (approvals >= NEW.required_approvals) <> (NEW.state IN ('APPROVED','DECIDED')) THEN", "IF false THEN", 1],
  ["SQL: a run may be REJECTED without a recorded refusal", DDL, "IF NEW.state = 'REJECTED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: a run may be DECIDED without a live claim", DDL, "IF NEW.state = 'DECIDED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: the approval policy may change after the request", DDL, "ELSIF NEW.required_approvals IS DISTINCT FROM OLD.required_approvals OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity THEN", "ELSIF false THEN", 1],
  ["SQL: a live claim may be taken over", DDL, "IF NOT (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN", "IF false THEN", 1],
  ["SQL: an expired claim may be renewed", DDL, "IF NEW.lease_expires_at <> OLD.lease_expires_at AND (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN", "IF false THEN", 1],
  ["SQL: a renewal may shorten a lease (trigger)", DDL, "IF NEW.lease_expires_at < OLD.lease_expires_at AND NOT NEW.released THEN", "IF false THEN", 1],
  ["SQL: decisions may be rewritten", DDL, "CREATE TRIGGER decisions_append_only BEFORE UPDATE OR DELETE ON ${S}.decisions FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();\n", "", 1],
  ["SQL: a decision may be applied to a terminal run", DDL, "IF NEW.applied AND current_state IN ('REJECTED','DECIDED','ABORTED') THEN", "IF false THEN", 1],
  ["SQL: an outbox event may be rewritten", DDL, "IF NEW.event_id <> OLD.event_id OR NEW.run_id <> OLD.run_id OR NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.created_at <> OLD.created_at THEN", "IF false THEN", 1],
  ["SQL: attempts may jump", DDL, "IF NEW.attempts < OLD.attempts OR NEW.attempts > OLD.attempts + 1 THEN", "IF false THEN", 1],
  ["SQL: the run/outbox pairing is not checked at COMMIT", DDL, "CREATE CONSTRAINT TRIGGER runs_outbox_pairing AFTER INSERT OR UPDATE ON ${S}.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();\n", "", 1],
  ["SQL: an outbox event may exist for a run in the wrong state", DDL, "CREATE CONSTRAINT TRIGGER outbox_run_pairing AFTER INSERT ON ${S}.outbox DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();\n", "", 1],
  ["SQL: a run may have two decision events", DDL, "CREATE UNIQUE INDEX outbox_one_decision_event ON ${S}.outbox (run_id) WHERE kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED');", "", 1],
  ["SQL: a SENSITIVE run may need a single approver", DDL, "  CHECK (sensitivity IS DISTINCT FROM 'SENSITIVE' OR required_approvals = 2),\n", "", 1],
  ["SQL: an authenticated-looking assurance level is accepted", DDL, "CHECK (identity_assurance = 'HOST_ASSERTED')", "CHECK (identity_assurance IN ('HOST_ASSERTED','AUTHENTICATED'))", 1],
  ["SQL: the table may be truncated", DDL, "CREATE TRIGGER outbox_no_truncate BEFORE TRUNCATE ON ${S}.outbox FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();\n", "", 1],
  ["SQL: a reviewer's approvals are counted per row, not per reviewer", DDL, "SELECT DISTINCT ON (d.reviewer_id) d.reviewer_id, d.kind FROM ${S}.decisions d", "SELECT d.reviewer_id, d.kind FROM ${S}.decisions d", 1],
  ["SQL: sequences accept explicit values (seq can be forged)", DDL, "seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,", "seq bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,", 2],
  ["SQL: an actor id may be uppercase (two spellings, two approvers)", DDL, "const ACTOR_RE = \"^[a-z0-9][a-z0-9._@:+-]{0,127}$\";", "const ACTOR_RE = \"^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$\";", 1],
  ["SQL: an API function does not pin its search_path", DDL, SIGN, "SECURITY DEFINER AS $f$", 10],
  // ---- grants and installation
  ["grants: the application roles may write the tables", DDL, "`GRANT SELECT ON ALL TABLES IN SCHEMA ${S} TO ${role};`", "`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${S} TO ${role};`", 1],
  ["grants: every API function is granted to the reviewer role", DDL, "lines.push(`GRANT EXECUTE ON FUNCTION ${S}.${fn} TO ${roles[family]};`);", "lines.push(`GRANT EXECUTE ON FUNCTION ${S}.${fn} TO ${roles.reviewer};`);", 1],
  ["grants: PUBLIC may execute the functions", DDL, "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${S} FROM PUBLIC;\nRESET ROLE;", "RESET ROLE;", 1],
  ["grants: the roles carry no default timeouts", DDL, "ALTER ROLE ${role} SET lock_timeout = '5s'; ", "", 1],
  ["install: the owner may be a superuser or a LOGIN role", "src/coordinator/install.ts", "const bad = Object.entries(row).filter(([, v]) => v === true).map(([k]) => k);", "const bad: string[] = [];", 1],
  ["install: an existing schema is adopted without audit", "src/coordinator/install.ts", "    if (violations.length > 0) throw new CoordinatorInstallError(", "    if (false as boolean) throw new CoordinatorInstallError(", 1],
  ["install: a superuser is accepted as an application role", "src/coordinator/install.ts", "      if (r.rows[0].rolsuper) throw new CoordinatorInstallError(", "      if (false as boolean) throw new CoordinatorInstallError(", 1],
  ["audit: a disabled trigger goes unnoticed", "src/coordinator/install.ts", "    else if (found.enabled !== \"O\") v.push(", "    else if (false as boolean) v.push(", 1],
  ["audit: a write privilege of an application role goes unnoticed", "src/coordinator/install.ts", "for (const w of writes) v.push(", "for (const w of [] as typeof writes) v.push(", 1],
];

process.exit(runMutants({
  tests: ["tests/coordinator", "--bail=1"],
  mutants: MUTANTS,
}));
