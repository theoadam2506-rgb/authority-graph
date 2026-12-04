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
const INSTALL = "src/coordinator/install.ts";
const SIGN = "SECURITY DEFINER SET search_path = '' AS $f$";
/** [name, file, from, to, expected occurrences] */
const MUTANTS = [
  // ---- the store: error classification, transactions, timeouts, deadlines, strict JSON
  ["B5: any 5-character `code` (EPIPE, ECONNRESET...) is taken for a server answer", STORE, "if (err instanceof DatabaseError && typeof err.code === \"string\" && isDefiniteSqlState(err.code) && !terminal) {", "if (typeof (err as { code?: unknown }).code === \"string\" && isDefiniteSqlState((err as { code: string }).code) && !terminal) {", 1],
  ["B5: a lost COMMIT answer is reported as a plain error, not as uncertain", STORE, "  if (commitSent) return new CoordinatorError(\"COMMIT_UNCERTAIN\"", "  if (false as boolean) return new CoordinatorError(\"COMMIT_UNCERTAIN\"", 1],
  ["B5: a connection-class SQLSTATE (08xxx, 57P01-03) is reported as a refusal by the database", STORE, "const CONNECTION_LOST = (code: string): boolean => code.startsWith(\"08\") || code === \"57P01\" || code === \"57P02\" || code === \"57P03\";", "const CONNECTION_LOST = (_code: string): boolean => false;", 1],
  ["temporary objects are not discarded before a call", STORE, "this.settings = `DISCARD TEMP; SET LOCAL lock_timeout =", "this.settings = `SET LOCAL lock_timeout =", 1],
  ["the idle-in-transaction timeout is zero (disabled)", STORE, "SET LOCAL idle_in_transaction_session_timeout = ${ms(t.idleInTransactionTimeoutMs, 30_000)}", "SET LOCAL idle_in_transaction_session_timeout = 0", 1],
  ["the client deadline is an hour (a half-open connection hangs the caller)", STORE, "}, this.callTimeoutMs);", "}, 3_600_000);", 1],
  ["a lock timeout is reported as a generic refusal", STORE, "    if (err.code === \"55P03\") return new CoordinatorError(\"LOCK_TIMEOUT\"", "    if (false as boolean) return new CoordinatorError(\"LOCK_TIMEOUT\"", 1],
  ["a typed domain error from the database is turned into a generic refusal", STORE, "return code !== undefined && DOMAIN_CODES.has(code) ?", "return false as boolean ?", 1],
  ["the client does not validate identifiers (control characters reach the wire)", STORE, "  if (typeof value !== \"string\") throw new CoordinatorError(\"INVALID_INPUT\", `${what} must be a string`);\n  if (ACTOR_FIELDS", "  if (typeof value !== \"string\") throw new CoordinatorError(\"INVALID_INPUT\", `${what} must be a string`);\n  if (value.length > 0) return value;\n  if (ACTOR_FIELDS", 1],
  ["strict JSON accepts class instances, Map, Set and Date", STORE, "    if (typeof v === \"object\" && Object.getPrototypeOf(v) === Object.prototype) {", "    if (typeof v === \"object\" && v !== null) {", 1],
  ["the schema name is not validated", DDL, "if (!IDENTIFIER.test(name) || name === \"public\" || name.startsWith(\"pg_\")) throw", "if (false as boolean) throw", 1],
  ["a canonical actor id folds non-ASCII look-alikes (Kelvin sign)", IDS, "  if (/[^\\x00-\\x7f]/.test(raw)) throw new TypeError(\"not a valid actor id: non-ASCII characters are refused, not folded\");\n", "", 1],
  ["a canonical actor id is not lowercased", IDS, "const canonical = raw.toLowerCase();", "const canonical = raw;", 1],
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
  ["SQL: B2 the refusal payload carries the approver list again", DDL, "'stateWhenRefused', r.state, 'activeApprovalCount', active);", "'stateWhenRefused', r.state, 'activeApprovalCount', active, 'approvers', (SELECT coalesce(jsonb_agg(a.id), '[]'::pg_catalog.jsonb) FROM ${S}.active_approver_ids(p_run) a(id)));", 1],
  ["SQL: refusals are unbounded", DDL, "  IF p_kind = 'REJECT' AND n_refusals >= ${L.maxRefusals} THEN", "  IF false THEN", 1],
  ["SQL: B2 a refusal shares the approvals' budget again", DDL, "  IF p_kind = 'REJECT' AND n_refusals >= ${L.maxRefusals} THEN", "  IF p_kind = 'REJECT' AND n_refusals + n_other >= ${L.maxRefusals} THEN", 1],
  ["SQL: B4 a refusal after the decision gets no durable event", DDL, "  ELSIF v_late AND r.state = 'DECIDED' THEN", "  ELSIF false THEN", 1],
  ["SQL: B4 a revocation after the decision gets no durable event", DDL, "  ELSIF p_kind = 'REVOKE' AND r.state = 'DECIDED' AND has_active THEN", "  ELSIF false THEN", 1],
  ["SQL: B4 late events claim to cancel the effect", DDL, "'decidedFencingEpoch', r.decided_fencing_epoch, 'cancelsEffect', false);", "'decidedFencingEpoch', r.decided_fencing_epoch, 'cancelsEffect', true);", 2],
  ["SQL: a decision id reused for another decision is accepted", DDL, "IF prior.kind <> p_kind OR prior.reviewer_id <> p_reviewer OR prior.reason IS DISTINCT FROM p_reason THEN", "IF false THEN", 1],
  ["SQL: only the requester may request approval is not enforced", DDL, "IF r.requested_by <> p_actor THEN PERFORM ${S}.fail('NOT_REQUESTER', 'only the requester of a run may request its approval'", "IF false THEN PERFORM ${S}.fail('NOT_REQUESTER', 'only the requester of a run may request its approval'", 1],
  ["SQL: only the requester may abort a run is not enforced", DDL, "IF r.requested_by <> p_actor THEN PERFORM ${S}.fail('NOT_REQUESTER', 'only the requester of a run may abort it'", "IF false THEN PERFORM ${S}.fail('NOT_REQUESTER', 'only the requester of a run may abort it'", 1],
  ["SQL: the policy minimum is not enforced", DDL, "IF req < minimum THEN PERFORM ${S}.fail('POLICY_MISMATCH'", "IF false THEN PERFORM ${S}.fail('POLICY_MISMATCH'", 1],
  ["SQL: another requester may take over an existing run id", DDL, "IF r.requested_by <> p_requester THEN PERFORM ${S}.fail('RUN_EXISTS'", "IF false THEN PERFORM ${S}.fail('RUN_EXISTS'", 1],
  ["SQL: the approved action is not checked at completion", DDL, "IF r.action_digest IS DISTINCT FROM ${S}.action_hash(p_action) THEN", "IF false THEN", 1],
  ["SQL: a retry of the request with another action digest is a replay", DDL, "AND r.action_digest IS NOT DISTINCT FROM p_action_digest THEN", "THEN", 1],
  ["SQL: every claim token hashes to the same value", DDL, "SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex')", "SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('fixed', 'UTF8')), 'hex')", 1],
  ["SQL: a claim token may be short (low entropy)", DDL, "export const TOKEN_RE = \"^[A-Za-z0-9_-]{43,128}$\";", "export const TOKEN_RE = \"^[A-Za-z0-9_-]{1,128}$\";", 1],
  ["SQL: a claim retry by a process that only shares the worker id gets the claim", DDL, "IF c.worker_id = p_worker AND c.claim_token_hash = v_hash THEN RETURN QUERY", "IF c.worker_id = p_worker THEN RETURN QUERY", 1],
  ["SQL: the claim token is not checked by renew, release and complete", DDL, "IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> v_hash THEN", "IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker THEN", 3],
  ["SQL: the fencing epoch is not checked by renew, release and complete", DDL, "IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> v_hash THEN", "IF NOT FOUND OR c.worker_id <> p_worker OR c.claim_token_hash <> v_hash THEN", 3],
  ["SQL: a claim is renewed although the run can no longer be decided", DDL, "  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'the run is no longer approved: stop working on it'); END IF;\n", "", 1],
  ["SQL: a renewal may shorten the lease", DDL, "SET lease_expires_at = greatest(lease_expires_at, clock_timestamp()", "SET lease_expires_at = least(lease_expires_at, clock_timestamp()", 1],
  ["SQL: the lease duration is unbounded", DDL, "OR p_lease_ms > ${L.maxLeaseMs} THEN", "OR false THEN", 2],
  // (not a mutant: removing the function's own expired-claim check in complete_decision is equivalent by design — the runs_guard trigger answers the very same typed CLAIM_EXPIRED)
  ["SQL: a replay of the completion with another result is accepted", DDL, "IF NOT FOUND OR o.payload <> v_payload THEN", "IF NOT FOUND THEN", 1],
  ["SQL: the outbox payload is taken from the caller instead of being built from the run", DDL, "  v_payload := ${S}.approved_payload(p_run, r.required_approvals, r.action_digest, r.requested_by, p_epoch, p_result);", "  v_payload := coalesce(p_result, 'null'::pg_catalog.jsonb);", 1],
  ["SQL: an event is dispatched without any attempt", DDL, "IF o.attempts < 1 THEN PERFORM ${S}.fail('NO_ATTEMPT'", "IF false THEN PERFORM ${S}.fail('NO_ATTEMPT'", 1],
  ["SQL: the result size of a completion is unbounded", DDL, "  IF octet_length(coalesce(p_result, 'null'::pg_catalog.jsonb)::pg_catalog.text) > ${L.maxPayloadBytes} THEN", "  IF false THEN", 1],
  // ---- the SQL structure: triggers, constraints
  ["SQL: the version may skip", DDL, "IF NEW.version <> OLD.version + 1 THEN", "IF false THEN", 1],
  ["SQL: PENDING may jump to APPROVED", DDL, "WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','REJECTED','ABORTED']", "WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','REJECTED','ABORTED','APPROVED']", 1],
  ["SQL: the quorum is not enforced by the trigger", DDL, "IF (approvals >= NEW.required_approvals) <> (NEW.state IN ('APPROVED','DECIDED')) THEN", "IF false THEN", 1],
  ["SQL: a run may be REJECTED without a recorded refusal", DDL, "IF NEW.state = 'REJECTED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: a run may be DECIDED without a live claim", DDL, "IF NEW.state = 'DECIDED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: the approval policy and the action digest may change after the request", DDL, "ELSIF NEW.required_approvals IS DISTINCT FROM OLD.required_approvals OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity OR NEW.action_digest IS DISTINCT FROM OLD.action_digest THEN", "ELSIF false THEN", 1],
  ["SQL: only the policy, not the action digest, is immutable", DDL, "OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity OR NEW.action_digest IS DISTINCT FROM OLD.action_digest THEN", "OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity THEN", 1],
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
  ["SQL: sequences accept explicit values (seq can be forged)", DDL, "seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,", "seq bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,", 3],
  ["SQL: an actor id may be uppercase (two spellings, two approvers)", DDL, "const ACTOR_RE = \"^[a-z0-9][a-z0-9._@:+-]{0,127}$\";", "const ACTOR_RE = \"^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$\";", 1],
  ["SQL: ids may contain ':' (event ids stop being injective)", DDL, "const NAME_RE = \"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$\";", "const NAME_RE = \"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$\";", 1],
  ["SQL: an API function does not pin its search_path", DDL, "SECURITY DEFINER SET search_path = '' AS $f$", "SECURITY DEFINER AS $f$", 13],
  ["SQL: a type name in a function body is not pg_catalog-qualified (temporary-table shadowing)", DDL, "ARRAY[]::pg_catalog.text[]", "ARRAY[]::text[]", 2],
  ["SQL: a variable type in an API function is not pg_catalog-qualified", DDL, "  v_hash pg_catalog.text;\n", "  v_hash text;\n", 4],
  // ---- late signals: the latch, the saturation policy, the gate
  ["SQL: a refusal beyond the refusal budget is an error again (it can be lost)", DDL, "    RETURN QUERY SELECT false, 'NOT_RECORDED:REFUSAL_BUDGET_EXHAUSTED'::pg_catalog.text, true, false, r.state, r.version, NULL::pg_catalog.text;\n    RETURN;", "    PERFORM ${S}.fail('DECISION_LIMIT', 'too many decisions recorded for this run');", 1],
  ["SQL: an attempt on a contested decision is accepted", DDL, "IF o.kind = 'RUN_APPROVED_DECIDED' AND o.status = 'PENDING' AND (r.late_refusal_count > 0 OR r.late_revocation_count > 0) THEN", "IF false THEN", 1],
  ["SQL: the latch may be reset or jumped (trigger)", DDL, "    IF (NEW.late_refusal_count, NEW.late_revocation_count) = (OLD.late_refusal_count, OLD.late_revocation_count)", "    IF false", 1],
  ["SQL: only a DECIDED run may carry a signal (constraint)", DDL, "  CHECK (state = 'DECIDED' OR (late_refusal_count = 0 AND late_revocation_count = 0)),\n", "", 1],
  ["SQL: the decision event does not say that its approvers are host-asserted", DDL, "'fencingEpoch', p_epoch, 'approversAssurance', 'HOST_ASSERTED',", "'fencingEpoch', p_epoch,", 1],
  ["store: the dispatch gate ignores the latch", STORE, "    if (run.lateRefusalCount > 0) return { blocked: true, reason: \"LATE_REFUSAL\", run };\n    if (run.lateRevocationCount > 0) return { blocked: true, reason: \"LATE_REVOCATION\", run };\n", "", 1],
  ["store: the dispatch gate lets an unknown run through", STORE, "if (run === undefined) return { blocked: true, reason: \"NO_SUCH_RUN\", run };", "if (run === undefined) return { blocked: false, reason: \"OK\", run };", 1],
  // ---- grants and installation
  ["grants: the application roles may read the claim token hash", DDL, "`GRANT SELECT (run_id, worker_id, fencing_epoch, lease_expires_at, released, updated_at) ON ${S}.claims TO ${role};`", "`GRANT SELECT ON ${S}.claims TO ${role};`", 1],
  ["grants: every API function is granted to the reviewer role", DDL, "lines.push(`GRANT EXECUTE ON FUNCTION ${S}.${fn} TO ${roles[family]};`);", "lines.push(`GRANT EXECUTE ON FUNCTION ${S}.${fn} TO ${roles.reviewer};`);", 1],
  ["grants: PUBLIC may execute the functions", DDL, "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${S} FROM PUBLIC;\nRESET ROLE;", "RESET ROLE;", 1],
  ["grants: the roles carry no default timeouts", DDL, "ALTER ROLE ${role} SET lock_timeout = '5s'; ", "", 1],
  ["install: the owner may be a superuser or a LOGIN role", INSTALL, "const bad = Object.entries(row).filter(([, v]) => v === true).map(([k]) => k);", "const bad: string[] = [];", 1],
  ["install: an existing schema is adopted without audit", INSTALL, "    if (violations.length > 0) throw new CoordinatorInstallError(", "    if (false as boolean) throw new CoordinatorInstallError(", 1],
  ["install: a superuser is accepted as an application role", INSTALL, "      if (r.rows[0].rolsuper) throw new CoordinatorInstallError(", "      if (false as boolean) throw new CoordinatorInstallError(", 1],
  // ---- store: transactions, deadlines, strict JSON (third revision)
  ["a transaction opens a bare BEGIN instead of explicit READ COMMITTED", STORE, "        await beginReadCommitted(c);\n        const applied = await c.query(this.settings);", "        await c.query(\"BEGIN\");\n        const applied = await c.query(this.settings);", 1],
  ["a failure commits instead of rolling back", STORE, "        const rolledBack = await Promise.race([safeRollback(client), deadline.then(() => false, () => false)]);", "        await client.query(\"COMMIT\").catch(() => undefined); const rolledBack = true;", 1],
  ["a broken connection goes back to the pool (it is released instead of destroyed)", STORE, "client.release(destroy || watch?.broken() ? true : undefined);", "client.release();", 1],
  ["a failed or hanging rollback does not destroy the client", STORE, "        destroy = !rolledBack;", "        destroy = false;", 1],
  ["the rollback is not bounded by the deadline (a hanging ROLLBACK hangs the caller)", STORE, "Promise.race([safeRollback(client), deadline.then(() => false, () => false)])", "safeRollback(client)", 1],
  ["the error listener of a client is not removed at the end of a call", STORE, "      watch?.stop();\n", "", 1],
  ["the per-call timeouts are not applied", STORE, "const applied = await c.query(this.settings);", "const applied = await c.query(\"SELECT 'on' AS sc\");", 1],
  ["the deadline does not mark COMMIT as uncertain once COMMIT was sent", STORE, "reject(new CoordinatorError(commitSent ? \"COMMIT_UNCERTAIN\" : \"CLIENT_TIMEOUT\"", "reject(new CoordinatorError(false ? \"COMMIT_UNCERTAIN\" : \"CLIENT_TIMEOUT\"", 1],
  ["strict JSON accepts NaN and Infinity", STORE, "return Number.isFinite(v) ? v : fail(\"non-finite number\");", "return v;", 1],
  ["strict JSON does not detect cycles in objects", STORE, "      if (path.has(v)) return fail(\"cycle\");\n      path.add(v);\n      const out: Record<string, unknown> = {};", "      path.add(v);\n      const out: Record<string, unknown> = {};", 1],
  ["strict JSON does not detect cycles in arrays", STORE, "      if (path.has(v)) return fail(\"cycle\");\n      path.add(v);\n      const out: unknown[] = [];", "      path.add(v);\n      const out: unknown[] = [];", 1],
  // Equivalent mutants (formally justified, NOT mutants of this list):
  //  - removing the UNCERTAIN -> CANCELLED prohibition from the transition table of outbox_guard: an UNCERTAIN event always has attempts >= 1 (the guard refuses UNCERTAIN with attempts < 1, and a status never
  //    returns to a lower attempt count), and the guard's SECOND, independent rule refuses CANCELLED with any attempt. The two layers are redundant by design; each alone suffices, so no single mutation of one is observable.
  //    The mutant that removes the SECOND rule is killed (a PENDING event with an attempt), and so is the one that allows UNCERTAIN -> PENDING.
  //  - dropping `|| timedOut` from the release of the client: a timed-out call has `destroy = true` set in the catch block (the deadline rejects the race, so the catch always runs), hence the term is redundant.
  //  - dropping the -0 normalization of strict JSON: JSON.stringify(-0) is "0" either way (the code was removed rather than kept as an unobservable branch).
  // ---- SQL: budgets, versions, latch (third revision)
  ["SQL: applied approvals/revocations are unbounded", DDL, "  ELSIF p_kind <> 'REJECT' AND v_applied AND n_applied >= ${L.maxDecisions} THEN", "  ELSIF false THEN", 1],
  ["SQL: not-applied decision rows (the spam sink) are unbounded", DDL, "  ELSIF p_kind <> 'REJECT' AND NOT v_applied AND n_noapplied >= ${L.maxDecisions} THEN", "  ELSIF false THEN", 1],
  ["SQL: the sink and the applied rows share one budget again", DDL, "  ELSIF p_kind <> 'REJECT' AND v_applied AND n_applied >= ${L.maxDecisions} THEN", "  ELSIF p_kind <> 'REJECT' AND v_applied AND n_applied + n_noapplied >= ${L.maxDecisions} THEN", 1],
  ["SQL: the expected version is ignored (decisions)", DDL, "IF p_expected IS NOT NULL AND p_kind <> 'REJECT' AND p_expected <> r.version THEN", "IF false THEN", 1],
  ["SQL: a refusal is bounced by a stale expected version (it must always land)", DDL, "IF p_expected IS NOT NULL AND p_kind <> 'REJECT' AND p_expected <> r.version THEN", "IF p_expected IS NOT NULL AND p_expected <> r.version THEN", 1],
  ["SQL: a refusal beyond the budget does not raise the latch", DDL, "    IF v_signal THEN\n      UPDATE ${S}.runs SET late_refusal_count = late_refusal_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;\n    END IF;\n", "", 1],
  ["SQL: a recorded late refusal does not raise the latch", DDL, "'RUN_LATE_REFUSAL', v_payload);\n    UPDATE ${S}.runs SET late_refusal_count = late_refusal_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;\n", "'RUN_LATE_REFUSAL', v_payload);\n", 1],
  ["SQL: a recorded late revocation does not raise the latch", DDL, "'RUN_LATE_REVOCATION', v_payload);\n    UPDATE ${S}.runs SET late_revocation_count = late_revocation_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;\n", "'RUN_LATE_REVOCATION', v_payload);\n", 1],
  ["SQL: a revocation beyond the budget is lost instead of latched", DDL, "  ELSIF p_kind = 'REVOKE' AND v_signal AND n_noapplied >= ${L.maxDecisions} THEN", "  ELSIF false THEN", 1],
  // ---- SQL: isolation, fencing and the delivery state machine (third revision)
  ["SQL: an API function accepts any isolation level (the fencing re-read can be stale)", DDL, "  PERFORM ${S}.require_read_committed();\n", "", 13],
  ["SQL: the isolation check never fails", DDL, "  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN PERFORM ${S}.fail('ISOLATION_LEVEL'", "  IF false THEN PERFORM ${S}.fail('ISOLATION_LEVEL'", 1],
  ["SQL: the claim is read without a lock by the completion (a takeover can interleave)", DDL, "FROM ${S}.claims cl WHERE cl.run_id = p_run FOR SHARE;", "FROM ${S}.claims cl WHERE cl.run_id = p_run;", 1],
  ["SQL: the dispatch gate does not lock the run (a signal can slip between check and attempt)", DDL, "FROM ${S}.runs x WHERE x.run_id = o.run_id FOR SHARE;", "FROM ${S}.runs x WHERE x.run_id = o.run_id;", 1],
  ["SQL: the event status is not re-read under its lock before an attempt", DDL, "WHERE x.event_id = p_event FOR UPDATE; -- re-read", "WHERE x.event_id = p_event; -- re-read", 1],
  ["SQL: an UNCERTAIN delivery may go back to PENDING", DDL, "      WHEN 'UNCERTAIN' THEN ARRAY['DISPATCHED','RESOLVED_NOT_DELIVERED']", "      WHEN 'UNCERTAIN' THEN ARRAY['DISPATCHED','RESOLVED_NOT_DELIVERED','PENDING']", 1],
  ["SQL: an event with an attempt may be CANCELLED", DDL, "IF NEW.status = 'CANCELLED' AND (OLD.attempts <> 0 OR NEW.attempts <> 0) THEN", "IF false THEN", 1],
  ["SQL: an event never attempted may be UNCERTAIN", DDL, "IF NEW.status = 'UNCERTAIN' AND NEW.attempts < 1 THEN", "IF false THEN", 1],
  ["SQL: an attempt is accepted on an UNCERTAIN event", DDL, "  IF o.status = 'UNCERTAIN' THEN PERFORM ${S}.fail('UNCERTAIN_EVENT'", "  IF false THEN PERFORM ${S}.fail('UNCERTAIN_EVENT'", 1],
  ["SQL: a CANCELLED or resolved event may be confirmed as dispatched", DDL, "  IF o.status IN ('CANCELLED','RESOLVED_NOT_DELIVERED') THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'this event was closed as not delivered'); END IF;", "", 1],
  ["SQL: any event (not only an UNCERTAIN one) can be administratively resolved", DDL, "  IF o.status <> 'UNCERTAIN' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only an UNCERTAIN event can be resolved'); END IF;", "", 1],
  ["SQL: the operator resolution needs no evidence", DDL, "IF p_evidence IS NULL OR char_length(p_evidence) < 10 OR char_length(p_evidence) > 2000 THEN", "IF false THEN", 1],
  ["SQL: delivery status changes are not written to the append-only history", DDL, "  PERFORM ${S}.outbox_status_change(p_event, v_to, p_actor, p_evidence);", "  UPDATE ${S}.outbox SET status = v_to WHERE event_id = p_event;", 1],
  // Not a mutant of this list: the fsync / full_page_writes check cannot be exercised by a test, because both are postmaster settings that cannot be changed on a running server (restarting it would break every other suite).
  // ---- cycle 4: D1-D9 and the deployment contract
  ["D7: a connection that arrives after the deadline is leaked (never released)", STORE, "acquiring.then((c) => { if (timedOut) c.release(); }", "acquiring.then((c) => { if (timedOut) void c; }", 1],
  ["D7: a connection that arrives after the deadline is destroyed (one reconnection per expired waiter)", STORE, "acquiring.then((c) => { if (timedOut) c.release(); }", "acquiring.then((c) => { if (timedOut) c.release(true); }", 1],
  ["D4: FATAL and PANIC after COMMIT are taken for a definite answer", STORE, "&& !terminal) {", ") {", 1],
  ["D6: a connection lost before COMMIT is returned as a raw driver error", STORE, "if (terminal || (err instanceof DatabaseError && typeof err.code === \"string\") || isTransportError(err)) return new CoordinatorError(\"CONNECTION_LOST\"", "if (false as boolean) return new CoordinatorError(\"CONNECTION_LOST\"", 1],
  ["D6: a lost lease at COMMIT is reported as a generic storage refusal", DDL, "(run %)', NEW.run_id USING ERRCODE = 'CR001', DETAIL = 'CLAIM_EXPIRED';", "(run %)', NEW.run_id USING ERRCODE = 'P0001';", 1],
  ["D5: the store does not ask for synchronous_commit = on", STORE, "SELECT pg_catalog.set_config('synchronous_commit', CASE WHEN pg_catalog.current_setting('synchronous_commit') = 'remote_apply' THEN 'remote_apply' ELSE 'on' END, true) AS sc", "SELECT pg_catalog.current_setting('synchronous_commit') AS sc", 1],
  ["D5: the store does not verify that synchronous_commit is in effect", STORE, "if (last?.rows?.[0]?.sc !== \"on\" && last?.rows?.[0]?.sc !== \"remote_apply\") throw", "if (false as boolean) throw", 1],
  ["D2: a record variable of outbox_record_attempt is not pg_catalog-qualified (temp-table shadowing)", DDL, "  o pg_catalog.record;\n  r pg_catalog.record;\n", "  o record;\n  r record;\n", 1],
  ["D2: v_to of outbox_resolve_uncertain is not pg_catalog-qualified", DDL, "  v_to pg_catalog.text;\n", "  v_to text;\n", 1],
  ["D3: the validity and readiness of an index are not described", INSTALL, "|| ' valid=' || x.indisvalid::text || ' ready=' || x.indisready::text || ' live='", "|| ' valid=t ready=t live='", 1],
  ["D1: the install of an existing schema does not require the roles", INSTALL, "if (options.roles === undefined || options.roles === null) throw new CoordinatorInstallError(", "if (false as boolean) throw new CoordinatorInstallError(", 1],
  ["D1: the audit does not require the roles", INSTALL, "  if (roles === undefined || roles === null || typeof roles !== \"object\") throw new CoordinatorInstallError(", "  if (false as boolean) throw new CoordinatorInstallError(", 1],
  ["D8: attempts may advance on an event that is no longer PENDING", DDL, "IF OLD.status <> 'PENDING' AND NEW.attempts <> OLD.attempts THEN", "IF false THEN", 1],
  ["deployment: the owner's CREATE right on the database goes unnoticed", INSTALL, "if ((await q<{ ok: boolean }>(\"SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok\", [owner]))[0]?.ok)", "if (false as boolean)", 1],
  ["deployment: objects owned by the owner outside the schema go unnoticed", INSTALL, "WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND n.nspname <> $2", "WHERE false AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND n.nspname <> $2", 1],
  ["deployment: functions owned by the owner outside the schema go unnoticed", INSTALL, "WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND n.nspname <> $2", "WHERE false AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND n.nspname <> $2", 1],
  ["D6: a client that died while idle ('not queryable') is returned as a raw driver error", STORE, "|socket hang up|not queryable/i", "|socket hang up/i", 1],
  ["D6: a session-ending SQLSTATE before COMMIT is taken for a refusal (not a lost connection)", STORE, "!terminal && !CONNECTION_LOST(err.code) && !isLikelySessionEnding(err.code)) return", "!terminal && !CONNECTION_LOST(err.code) && true) return", 1],
  ["SQLSTATE: every SQLSTATE is a definite answer after COMMIT (the severity label alone decides)", STORE, "typeof err.code === \"string\" && isDefiniteSqlState(err.code) && !terminal) {", "typeof err.code === \"string\" && !terminal) {", 1],
  ["SQLSTATE: the allow-list of definite codes is empty", STORE, "code === \"CR001\" || code.startsWith(\"P0\") || /^(22|23|40|42|0A|44)/.test(code) ||", "false ||", 1],
  ["deployment: a database-wide synchronous_commit weaker than on goes unnoticed", INSTALL, "(lower(cfg) LIKE 'synchronous\\\\_commit=%' AND", "(false AND", 1],
  ["deployment: synchronous_commit comparison is case sensitive", INSTALL, "lower(replace(cfg, '''', '')) NOT IN", "replace(cfg, '''', '') NOT IN", 1],
  ["deployment: session_replication_role set by the server goes unnoticed", INSTALL, "current_setting('session_replication_role') AS v\"))[0]?.v !== \"origin\"", "current_setting('session_replication_role') AS v\"))[0]?.v !== \"nothing\"", 1],
  ["deployment: database-wide settings go unnoticed", INSTALL, "WHERE s.setrole = 0 AND (s.setdatabase = 0", "WHERE false AND s.setrole = 0 AND (s.setdatabase = 0", 1],
  ["deployment: a parameter grant on session_replication_role goes unnoticed", INSTALL, "if ((await q<{ ok: boolean }>(\"SELECT has_parameter_privilege($1, $2, 'SET') AS ok\", [who, param]))[0]?.ok &&", "if (false &&", 1],
  // ---- audit and installation (reference derived from the build)
  ["SQL: a decision is not re-checked against the lease at COMMIT", DDL, "IF TG_OP = 'UPDATE' AND NEW.state = 'DECIDED' AND OLD.state <> 'DECIDED' AND NOT EXISTS (", "IF false AND NOT EXISTS (", 1],
  ["SQL: config and schema_info may be truncated", DDL, "CREATE TRIGGER config_no_truncate BEFORE TRUNCATE ON ${S}.config FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();\nCREATE TRIGGER schema_info_no_truncate BEFORE TRUNCATE ON ${S}.schema_info FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();\n", "", 1],
  ["audit: the persistence of a table (UNLOGGED) is not described", INSTALL, "c.relname, c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.relreplident, c.relpersistence,", "c.relname, c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.relreplident, 'p'::text,", 1],
  ["audit: sequence parameters are not described", INSTALL, "for (const r of await q<{ line: string }>(\"SELECT c.relname || ' type=' || s.seqtypid::regtype::text", "for (const r of [] as { line: string }[] || await q<{ line: string }>(\"SELECT c.relname || ' type=' || s.seqtypid::regtype::text", 1],
  ["audit: other kinds of schema objects (operators, collations, text search...) are not described", INSTALL, "for (const r of await q<{ line: string }>(`SELECT 'operator ' || oprname::text AS line", "for (const r of [] as { line: string }[] || await q<{ line: string }>(`SELECT 'operator ' || oprname::text AS line", 1],
  ["audit: the column collation is not described", INSTALL, "' collation=' || a.attcollation::regcollation::text || ' stattarget='", "' collation=x stattarget='", 1],
  ["audit: the default privileges of the owner go unnoticed", INSTALL, "WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)\", [owner])) v.push(", "WHERE false AND d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)\", [owner])) v.push(", 1],
  ["audit: a disabled trigger goes unnoticed (the enabled state is not described)", INSTALL, "pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text AS line", "pg_get_triggerdef(t.oid) || ' enabled=O' AS line", 1],
  ["audit: relation and column privileges are not compared", INSTALL, "  if (withGrants) {\n    for (const r of await q<{ line: string }>(\"SELECT c.relname || ' ' || a AS line", "  if (false as boolean) {\n    for (const r of await q<{ line: string }>(\"SELECT c.relname || ' ' || a AS line", 1],
  ["audit: an object present in the live catalog but not in the reference goes unnoticed", INSTALL, "    for (const l of live) if (!refSet.has(l)) v.push(", "    for (const l of [] as string[]) if (!refSet.has(l)) v.push(", 1],
  ["audit: an object of the reference missing from the live catalog goes unnoticed", INSTALL, "    for (const l of expected) if (!liveSet.has(l)) v.push(", "    for (const l of [] as string[]) if (!liveSet.has(l)) v.push(", 1],
  ["audit: a pinned fingerprint is not compared", INSTALL, "if (fp !== opts.expectedFingerprint) v.push(", "if (false as boolean) v.push(", 1],
  ["audit: the schema is read (code of a pre-existing schema may run) before the catalog is validated", INSTALL, "  if (v.length === 0) {\n    try {\n      const info", "  if (true as boolean) {\n    try {\n      const info", 1],
  ["audit: the schema version is not checked", INSTALL, "if (info.length !== 1 || info[0]?.version !== COORDINATOR_SCHEMA_VERSION) v.push(", "if (false as boolean) v.push(", 1],
  ["audit: the owner's role membership goes unnoticed", INSTALL, "    for (const g of await q<{ rolname: string; admin_option: boolean }>(", "    for (const g of [] as { rolname: string; admin_option: boolean }[] || await q<{ rolname: string; admin_option: boolean }>(", 1],
  ["audit: a member of the owner role goes unnoticed", INSTALL, "  for (const m of await q<{ rolname: string; admin_option: boolean }>(", "  for (const m of [] as { rolname: string; admin_option: boolean }[] || await q<{ rolname: string; admin_option: boolean }>(", 1],
  ["audit: elevated role attributes go unnoticed", INSTALL, "    if (r.rolsuper || r.rolcreaterole || r.rolcreatedb || r.rolreplication || r.rolbypassrls) v.push(", "    if (false as boolean) v.push(", 1],
  ["audit: an application role that can CREATE in the database goes unnoticed", INSTALL, "      if ((await q<{ ok: boolean }>(\"SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok\"", "      if (false && (await q<{ ok: boolean }>(\"SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok\"", 1],
  ["audit: the strict TEMP check is skipped", INSTALL, "if (roles !== undefined && opts.strictTemp === true) {", "if (false as boolean) {", 1],
  ["grants: the application roles may write the tables", DDL, "GRANT SELECT ON ${S}.schema_info,", "GRANT SELECT, INSERT, UPDATE, DELETE ON ${S}.schema_info,", 1],
];

process.exit(runMutants({
  tests: ["tests/coordinator", "--bail=1"],
  env: { COORDINATOR_TEST_NO_AUDIT: "1" }, // a mutant must be killed by a behaviour test, not by the harness precondition that audits every freshly installed schema
  mutants: process.env.MUTANT_FILTER ? MUTANTS.filter((m) => new RegExp(process.env.MUTANT_FILTER).test(m[0])) : MUTANTS, // MUTANT_FILTER (a regular expression on the name) re-runs a subset while developing; CI runs them all
}));
