/**
 * Durable coordinator — the SQL schema.
 *
 * SECURITY MODEL (read this before changing anything). Everything lives in ONE dedicated PostgreSQL schema (`authority_coordinator` by default), separate from the
 * Authority event journal, owned by a DEDICATED, non-login, non-superuser OWNER role that the application never uses. The application roles (requester, reviewer, worker,
 * dispatcher, reader) hold SELECT on the tables (except the claim token hash column) and NOTHING ELSE on them: no INSERT, UPDATE, DELETE, TRUNCATE, no sequence, no DDL, no LOCK stronger than ACCESS SHARE.
 * Every mutation goes through a SECURITY DEFINER function owned by the owner, with `search_path` pinned to the empty path, EXECUTE revoked from PUBLIC and
 * granted to ONE role family only. The functions validate identifiers strictly, lock the run row, recompute the approval policy (quorum, requester/approver separation, limits),
 * check claims and fencing, build the outbox payloads THEMSELVES, and take every timestamp and sequence from the server. Nothing the client supplies is trusted as a fact: only as
 * a request. Row triggers re-check the structure (transitions, version, pairing at COMMIT, append-only) as a second layer against mistakes of the owner side.
 *
 * WHAT THIS DOES NOT PROVE: the roles separate DUTIES (who may call which function), they do not identify PEOPLE. A caller holding the reviewer role can still pass ANY reviewer
 * id; reviewer ids are host assertions (`identity_assurance` is pinned to 'HOST_ASSERTED'). Without a real authentication of the reviewer (a later PR) this is NOT an approval
 * system that may be used in production.
 */
export const DEFAULT_COORDINATOR_SCHEMA = "authority_coordinator";
export const COORDINATOR_SCHEMA_VERSION = 1;

/** Bounds enforced by the database functions (and mirrored here for the host). */
export const LIMITS = {
  /** Distinct reviewers that may hold an active approval on one run. */
  maxActiveApprovals: 32,
  /** Decision rows of kind APPROVE/REVOKE per run. */
  maxDecisions: 1000,
  /** Decision rows of kind REJECT per run: counted APART, so a valid refusal never fails for the number of approvals or revocations recorded before it (nor after the run is terminal). */
  maxRefusals: 100,
  /** Bound of the JSON `result` of a completion, measured by the database on its `jsonb::text` form. The client refuses what is over half of it on the compact form: a NECESSARY check, not a sufficient one (the database form can be larger, e.g. 1e300). */
  maxPayloadBytes: 64 * 1024,
  maxClientResultBytes: 32 * 1024,
  minLeaseMs: 10,
  maxLeaseMs: 15 * 60 * 1000,
} as const;

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,40}$/;
/** Run, decision and worker ids: ASCII, no whitespace, no ":" (so the colon-separated outbox event ids are injective), 1-128 characters. Reviewer and requester ids ("actors"): lowercase ASCII (canonical form). */
const NAME_RE = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
const ACTOR_RE = "^[a-z0-9][a-z0-9._@:+-]{0,127}$";
export const NAME_PATTERN = new RegExp(NAME_RE);
export const ACTOR_PATTERN = new RegExp(ACTOR_RE);

/** A PostgreSQL identifier (schema or role name) is only ever substituted after this check (lowercase, no quoting needed). */
export function assertIdentifier(name: string, what: string): string {
  if (!IDENTIFIER.test(name) || name === "public" || name.startsWith("pg_")) throw new Error(`invalid ${what}: lowercase letters, digits and underscores only (max 41 characters), not "public" nor "pg_*"`);
  return name;
}

export interface CoordinatorInstallOptions {
  readonly schema: string;
  /** The dedicated owner role (NOLOGIN, not superuser): owns every object; the application never connects as it. */
  readonly owner: string;
  /** Minimum number of distinct approvers for an ORDINARY operation (SENSITIVE is always 2). Default 1. */
  readonly ordinaryMinApprovals?: 1 | 2;
}
export const TOKEN_RE = "^[A-Za-z0-9_-]{43,128}$";
export const TOKEN_PATTERN = new RegExp(TOKEN_RE);
export const ACTION_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export function coordinatorSchemaSql(options: CoordinatorInstallOptions): string {
  const S = assertIdentifier(options.schema, "schema name");
  const O = assertIdentifier(options.owner, "owner role");
  const ordinaryMin = options.ordinaryMinApprovals ?? 1;
  if (ordinaryMin !== 1 && ordinaryMin !== 2) throw new Error("ordinaryMinApprovals must be 1 or 2");
  const L = LIMITS;
  return `
CREATE SCHEMA ${S} AUTHORIZATION ${O};
REVOKE ALL ON SCHEMA ${S} FROM PUBLIC;
SET LOCAL ROLE ${O};

CREATE TABLE ${S}.schema_info (version integer NOT NULL); -- informational: nothing the audit decides is read from here (a schema can write its own fingerprints; see install.ts)
CREATE TABLE ${S}.config (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), ordinary_min smallint NOT NULL CHECK (ordinary_min IN (1, 2)));
INSERT INTO ${S}.config (ordinary_min) VALUES (${ordinaryMin});

CREATE TABLE ${S}.runs (
  run_id text PRIMARY KEY CHECK (run_id ~ '${NAME_RE}'),
  requested_by text NOT NULL CHECK (requested_by ~ '${ACTOR_RE}'),
  state text NOT NULL CHECK (state IN ('PENDING','AWAITING_APPROVAL','APPROVED','REJECTED','DECIDED','ABORTED')),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  required_approvals smallint CHECK (required_approvals IN (1, 2)),
  sensitivity text CHECK (sensitivity IN ('ORDINARY','SENSITIVE')),
  action_digest text CHECK (action_digest ~ '^[0-9a-f]{64}$'),
  outcome text CHECK (outcome IN ('APPROVED','REJECTED')),
  decided_fencing_epoch bigint CHECK (decided_fencing_epoch >= 1),
  -- LATCH: how many refusals / revocations by an approver arrived AFTER the decision. Monotonic, saturating, never subject to any row budget: it is what a dispatcher reads to know that the
  -- decision is contested, even when the log of late refusals is full. Only a DECIDED run can have a non-zero value.
  late_refusal_count bigint NOT NULL DEFAULT 0 CHECK (late_refusal_count >= 0),
  late_revocation_count bigint NOT NULL DEFAULT 0 CHECK (late_revocation_count >= 0),
  aborted_by text CHECK (aborted_by ~ '${ACTOR_RE}'),
  abort_reason text CHECK (char_length(abort_reason) <= 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (state NOT IN ('AWAITING_APPROVAL','APPROVED','DECIDED') OR (required_approvals IS NOT NULL AND sensitivity IS NOT NULL AND action_digest IS NOT NULL)),
  CHECK (sensitivity IS DISTINCT FROM 'SENSITIVE' OR required_approvals = 2),
  CHECK ((state = 'DECIDED') = (decided_fencing_epoch IS NOT NULL)),
  CHECK (state = 'DECIDED' OR (late_refusal_count = 0 AND late_revocation_count = 0)),
  CHECK (outcome IS NOT DISTINCT FROM (CASE state WHEN 'DECIDED' THEN 'APPROVED' WHEN 'REJECTED' THEN 'REJECTED' END)),
  CHECK ((state = 'ABORTED') = (aborted_by IS NOT NULL))
);

CREATE TABLE ${S}.decisions (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL REFERENCES ${S}.runs (run_id),
  decision_id text NOT NULL CHECK (decision_id ~ '${NAME_RE}'),
  kind text NOT NULL CHECK (kind IN ('APPROVE','REJECT','REVOKE')),
  reviewer_id text NOT NULL CHECK (reviewer_id ~ '${ACTOR_RE}'),
  identity_assurance text NOT NULL CHECK (identity_assurance = 'HOST_ASSERTED'),
  reason text CHECK (char_length(reason) <= 2000),
  applied boolean NOT NULL,
  disposition text NOT NULL,
  state_before text NOT NULL CHECK (state_before IN ('PENDING','AWAITING_APPROVAL','APPROVED','REJECTED','DECIDED','ABORTED')),
  state_after text NOT NULL CHECK (state_after IN ('PENDING','AWAITING_APPROVAL','APPROVED','REJECTED','DECIDED','ABORTED')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, decision_id),
  CHECK ((disposition = 'APPLIED') = applied)
);
CREATE INDEX decisions_by_run ON ${S}.decisions (run_id, seq);

CREATE TABLE ${S}.claims (
  run_id text PRIMARY KEY REFERENCES ${S}.runs (run_id),
  worker_id text NOT NULL CHECK (worker_id ~ '${NAME_RE}'),
  claim_token_hash text NOT NULL CHECK (claim_token_hash ~ '^[0-9a-f]{64}$'), -- sha-256 of a bearer token; application roles have NO privilege on this column

  fencing_epoch bigint NOT NULL CHECK (fencing_epoch >= 1),
  lease_expires_at timestamptz NOT NULL,
  released boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE ${S}.outbox (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 400),
  run_id text NOT NULL REFERENCES ${S}.runs (run_id),
  kind text NOT NULL CHECK (kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED','RUN_LATE_REFUSAL','RUN_LATE_REVOCATION')),
  payload jsonb NOT NULL,
  -- PENDING: not delivered, maybe attempted. DISPATCHED: delivered (confirmed). CANCELLED: withdrawn when NO attempt had been recorded (a dispatcher that acted without recording an attempt first is outside what the database can know). UNCERTAIN: attempted, outcome unknown — it can only become
  -- DISPATCHED or, through an audited operator resolution, RESOLVED_NOT_DELIVERED; it can NEVER become CANCELLED or PENDING (an uncertain delivery is never turned into a guaranteed absence).
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DISPATCHED','CANCELLED','UNCERTAIN','RESOLVED_NOT_DELIVERED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'DISPATCHED') = (dispatched_at IS NOT NULL))
);
-- A run has at most ONE decision event (decided or rejected); late refusals are separate events (one per refusing decision).
-- The audited history of every delivery-status change (who, why, when): append-only, written by the same functions that change the status, never rewritten.
CREATE TABLE ${S}.outbox_history (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL REFERENCES ${S}.outbox (event_id),
  from_status text NOT NULL,
  to_status text NOT NULL,
  actor text NOT NULL CHECK (actor ~ '${ACTOR_RE}'),
  note text CHECK (char_length(note) <= 2000),
  attempts_then integer NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX outbox_history_by_event ON ${S}.outbox_history (event_id, seq);
CREATE UNIQUE INDEX outbox_one_decision_event ON ${S}.outbox (run_id) WHERE kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED');
CREATE INDEX outbox_pending ON ${S}.outbox (seq) WHERE status = 'PENDING';

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- internal helpers (never granted to an application role)
CREATE FUNCTION ${S}.fail(p_code text, p_message text) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  RAISE EXCEPTION '%', p_message USING ERRCODE = 'CR001', DETAIL = p_code;
END
$f$;

CREATE FUNCTION ${S}.require_name(p_value text, p_what text) RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $f$
BEGIN
  IF p_value IS NULL OR p_value !~ '${NAME_RE}' THEN PERFORM ${S}.fail('INVALID_INPUT', p_what || ' is not a valid identifier'); END IF;
END
$f$;

CREATE FUNCTION ${S}.require_actor(p_value text, p_what text) RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $f$
BEGIN
  IF p_value IS NULL OR p_value !~ '${ACTOR_RE}' THEN PERFORM ${S}.fail('INVALID_INPUT', p_what || ' is not a valid (canonical, lowercase) actor id'); END IF;
END
$f$;

-- The functions' guarantees (the run row lock serializes claim operations, a claim read is current) assume READ COMMITTED: under REPEATABLE READ or SERIALIZABLE a transaction opened BEFORE another session's
-- release/takeover could still read the old claim and decide with it. They refuse to run at any other level (the store always opens READ COMMITTED).
CREATE FUNCTION ${S}.require_read_committed() RETURNS void LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN PERFORM ${S}.fail('ISOLATION_LEVEL', 'the coordinator functions require a READ COMMITTED transaction'); END IF;
END
$f$;

CREATE FUNCTION ${S}.require_token(p_value text) RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $f$
BEGIN
  IF p_value IS NULL OR p_value !~ '${TOKEN_RE}' THEN PERFORM ${S}.fail('INVALID_INPUT', 'claim token must be 43 to 128 URL-safe characters'); END IF;
END
$f$;

CREATE FUNCTION ${S}.require_digest(p_value text) RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $f$
BEGIN
  IF p_value IS NULL OR p_value !~ '^[0-9a-f]{64}$' THEN PERFORM ${S}.fail('INVALID_INPUT', 'action digest must be a lowercase sha-256 hex digest'); END IF;
END
$f$;

-- The claim token is a BEARER SECRET: the database hashes it itself and only the hash is stored (and the hash column is not readable by any application role), so nothing readable can be replayed as a credential.
CREATE FUNCTION ${S}.token_hash(p_token text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex')
$f$;

CREATE FUNCTION ${S}.action_hash(p_action text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_action, 'UTF8')), 'hex')
$f$;

CREATE FUNCTION ${S}.decision_event_id(p_run text, p_kind text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT 'coordinator:v1:' || p_run || ':' || p_kind
$f$;

CREATE FUNCTION ${S}.late_refusal_event_id(p_run text, p_decision text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT 'coordinator:v1:' || p_run || ':RUN_LATE_REFUSAL:' || p_decision
$f$;

-- Reviewers whose LATEST applied APPROVE/REVOKE is an APPROVE: a reviewer counts at most once, however many times they approved.
CREATE FUNCTION ${S}.active_approver_ids(p_run text) RETURNS SETOF text LANGUAGE sql STABLE SET search_path = '' AS $f$
  SELECT latest.reviewer_id FROM (
    SELECT DISTINCT ON (d.reviewer_id) d.reviewer_id, d.kind FROM ${S}.decisions d
    WHERE d.run_id = p_run AND d.applied AND d.kind IN ('APPROVE','REVOKE') ORDER BY d.reviewer_id, d.seq DESC
  ) latest WHERE latest.kind = 'APPROVE' ORDER BY latest.reviewer_id
$f$;

CREATE FUNCTION ${S}.active_approvals(p_run text) RETURNS integer LANGUAGE sql STABLE SET search_path = '' AS $f$
  SELECT count(*)::pg_catalog.int4 FROM ${S}.active_approver_ids(p_run)
$f$;

CREATE FUNCTION ${S}.late_revocation_event_id(p_run text, p_decision text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT 'coordinator:v1:' || p_run || ':RUN_LATE_REVOCATION:' || p_decision
$f$;

-- The approvers are a SNAPSHOT taken at completion (a later revocation does not edit it: it becomes a RUN_LATE_REVOCATION event). The epoch and the requester travel with the event.
CREATE FUNCTION ${S}.approved_payload(p_run text, p_required smallint, p_digest text, p_requested_by text, p_epoch bigint, p_result jsonb) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $f$
  SELECT jsonb_build_object('runId', p_run, 'outcome', 'APPROVED', 'requiredApprovals', p_required, 'actionDigest', p_digest, 'requestedBy', p_requested_by, 'fencingEpoch', p_epoch, 'approversAssurance', 'HOST_ASSERTED',
    'approvers', (SELECT coalesce(jsonb_agg(a.id ORDER BY a.id), '[]'::pg_catalog.jsonb) FROM ${S}.active_approver_ids(p_run) a(id)), 'result', coalesce(p_result, 'null'::pg_catalog.jsonb))
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- structural guards (second layer): triggers
CREATE FUNCTION ${S}.forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  RAISE EXCEPTION 'coordinator: % on %.% is forbidden', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'P0001';
END
$f$;

CREATE FUNCTION ${S}.runs_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  approvals pg_catalog.int4;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'PENDING' OR NEW.version <> 0 THEN
      RAISE EXCEPTION 'coordinator: a run starts PENDING at version 0' USING ERRCODE = 'P0001';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.run_id <> OLD.run_id OR NEW.created_at <> OLD.created_at OR NEW.requested_by <> OLD.requested_by THEN
    RAISE EXCEPTION 'coordinator: run_id, requested_by and created_at are immutable' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'coordinator: the version of run % must advance by exactly one (% -> %)', OLD.run_id, OLD.version, NEW.version USING ERRCODE = 'P0001';
  END IF;
  IF OLD.state = 'DECIDED' AND NEW.state = 'DECIDED' THEN
    -- The ONLY change a DECIDED run accepts: a late refusal / revocation raising its latch counters (monotonic, one at a time, nothing else touched).
    IF (NEW.late_refusal_count, NEW.late_revocation_count) = (OLD.late_refusal_count, OLD.late_revocation_count)
       OR NEW.late_refusal_count NOT BETWEEN OLD.late_refusal_count AND OLD.late_refusal_count + 1 OR NEW.late_revocation_count NOT BETWEEN OLD.late_revocation_count AND OLD.late_revocation_count + 1
       OR (NEW.late_refusal_count <> OLD.late_refusal_count AND NEW.late_revocation_count <> OLD.late_revocation_count)
       OR (NEW.state, NEW.outcome, NEW.decided_fencing_epoch, NEW.required_approvals, NEW.sensitivity, NEW.action_digest) IS DISTINCT FROM (OLD.state, OLD.outcome, OLD.decided_fencing_epoch, OLD.required_approvals, OLD.sensitivity, OLD.action_digest) THEN
      RAISE EXCEPTION 'coordinator: a DECIDED run only accepts a late-signal counter increment' USING ERRCODE = 'P0001';
    END IF;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NOT (NEW.state = ANY (CASE OLD.state
      WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','REJECTED','ABORTED']
      WHEN 'AWAITING_APPROVAL' THEN ARRAY['AWAITING_APPROVAL','APPROVED','REJECTED','ABORTED']
      WHEN 'APPROVED' THEN ARRAY['APPROVED','AWAITING_APPROVAL','REJECTED','DECIDED','ABORTED']
      ELSE ARRAY[]::pg_catalog.text[] END)) THEN
    RAISE EXCEPTION 'coordinator: illegal transition % -> % for run %', OLD.state, NEW.state, OLD.run_id USING ERRCODE = 'P0001';
  END IF;
  IF OLD.state = 'PENDING' AND NEW.state = 'AWAITING_APPROVAL' THEN
    NULL; -- the policy is set exactly here, and never changes afterwards
  ELSIF NEW.required_approvals IS DISTINCT FROM OLD.required_approvals OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity OR NEW.action_digest IS DISTINCT FROM OLD.action_digest THEN
    RAISE EXCEPTION 'coordinator: the approval policy and the action digest of run % are immutable once requested', OLD.run_id USING ERRCODE = 'P0001';
  END IF;
  IF NEW.state IN ('AWAITING_APPROVAL','APPROVED','DECIDED') THEN
    approvals := ${S}.active_approvals(NEW.run_id);
    IF (approvals >= NEW.required_approvals) <> (NEW.state IN ('APPROVED','DECIDED')) THEN
      RAISE EXCEPTION 'coordinator: run % in % has % active approval(s) for a quorum of %', NEW.run_id, NEW.state, approvals, NEW.required_approvals USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW.state = 'REJECTED' AND NOT EXISTS (SELECT 1 FROM ${S}.decisions d WHERE d.run_id = NEW.run_id AND d.kind = 'REJECT' AND d.applied) THEN
    RAISE EXCEPTION 'coordinator: run % cannot be REJECTED without a recorded, applied refusal', NEW.run_id USING ERRCODE = 'P0001';
  END IF;
  IF NEW.state = 'DECIDED' AND NOT EXISTS (
      SELECT 1 FROM ${S}.claims c
      WHERE c.run_id = NEW.run_id AND c.fencing_epoch = NEW.decided_fencing_epoch AND NOT c.released AND c.lease_expires_at > clock_timestamp()) THEN
    -- A lease that runs out between the function's own check and this one is the same typed, retryable answer as the function's.
    RAISE EXCEPTION 'the claim expired or was released' USING ERRCODE = 'CR001', DETAIL = 'CLAIM_EXPIRED';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.decisions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  current_state pg_catalog.text;
BEGIN
  SELECT r.state INTO current_state FROM ${S}.runs r WHERE r.run_id = NEW.run_id;
  IF current_state IS DISTINCT FROM NEW.state_before THEN
    RAISE EXCEPTION 'coordinator: decision recorded against state % but the run is %', NEW.state_before, current_state USING ERRCODE = 'P0001';
  END IF;
  IF NEW.applied AND current_state IN ('REJECTED','DECIDED','ABORTED') THEN
    RAISE EXCEPTION 'coordinator: nothing can be applied to a % run', current_state USING ERRCODE = 'P0001';
  END IF;
  IF NOT NEW.applied AND NEW.state_after <> NEW.state_before THEN
    RAISE EXCEPTION 'coordinator: a decision that was not applied cannot change the state' USING ERRCODE = 'P0001';
  END IF;
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.claims_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  run_state pg_catalog.text;
BEGIN
  SELECT r.state INTO run_state FROM ${S}.runs r WHERE r.run_id = NEW.run_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.fencing_epoch <> 1 OR NEW.released OR run_state <> 'APPROVED' THEN
      RAISE EXCEPTION 'coordinator: a first claim has epoch 1 and needs an APPROVED run' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.run_id <> OLD.run_id THEN RAISE EXCEPTION 'coordinator: claim run_id is immutable' USING ERRCODE = 'P0001'; END IF;
  IF NEW.fencing_epoch = OLD.fencing_epoch THEN
    IF NEW.worker_id <> OLD.worker_id OR NEW.claim_token_hash <> OLD.claim_token_hash THEN RAISE EXCEPTION 'coordinator: a claim keeps its holder within an epoch' USING ERRCODE = 'P0001'; END IF;
    IF OLD.released AND NOT NEW.released THEN RAISE EXCEPTION 'coordinator: a released claim stays released' USING ERRCODE = 'P0001'; END IF;
    IF NEW.lease_expires_at <> OLD.lease_expires_at AND (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN
      RAISE EXCEPTION 'coordinator: a released or expired claim cannot be renewed' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.lease_expires_at < OLD.lease_expires_at AND NOT NEW.released THEN
      RAISE EXCEPTION 'coordinator: a renewal never shortens a lease' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.fencing_epoch = OLD.fencing_epoch + 1 THEN
    IF NOT (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN
      RAISE EXCEPTION 'coordinator: a live claim cannot be taken over' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.released OR run_state <> 'APPROVED' THEN
      RAISE EXCEPTION 'coordinator: a new epoch needs an APPROVED run and starts unreleased' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    RAISE EXCEPTION 'coordinator: the fencing epoch advances by exactly one (% -> %)', OLD.fencing_epoch, NEW.fencing_epoch USING ERRCODE = 'P0001';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.outbox_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.attempts <> 0 THEN RAISE EXCEPTION 'coordinator: an outbox row starts PENDING with 0 attempts' USING ERRCODE = 'P0001'; END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.event_id <> OLD.event_id OR NEW.run_id <> OLD.run_id OR NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'coordinator: an outbox event is immutable (only its delivery status changes)' USING ERRCODE = 'P0001';
  END IF;
  -- The delivery status machine. An UNCERTAIN delivery (attempted, outcome unknown) can become DISPATCHED (confirmed) or RESOLVED_NOT_DELIVERED (audited operator resolution): NEVER CANCELLED or PENDING.
  -- CANCELLED is only reachable from PENDING with NO attempt (so "never delivered" is provable). DISPATCHED, CANCELLED and RESOLVED_NOT_DELIVERED are final.
  IF NEW.status <> OLD.status AND NOT (NEW.status = ANY (CASE OLD.status
      WHEN 'PENDING' THEN ARRAY['DISPATCHED','CANCELLED','UNCERTAIN']
      WHEN 'UNCERTAIN' THEN ARRAY['DISPATCHED','RESOLVED_NOT_DELIVERED']
      ELSE ARRAY[]::pg_catalog.text[] END)) THEN
    RAISE EXCEPTION 'coordinator: illegal delivery transition % -> %', OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CANCELLED' AND (OLD.attempts <> 0 OR NEW.attempts <> 0) THEN RAISE EXCEPTION 'coordinator: an event with an attempt cannot be cancelled' USING ERRCODE = 'P0001'; END IF;
  IF NEW.status = 'UNCERTAIN' AND NEW.attempts < 1 THEN RAISE EXCEPTION 'coordinator: nothing was attempted, so nothing is uncertain' USING ERRCODE = 'P0001'; END IF;
  IF NEW.status = 'DISPATCHED' AND OLD.status = 'PENDING' AND NEW.attempts = 0 THEN RAISE EXCEPTION 'coordinator: an event is dispatched after at least one attempt' USING ERRCODE = 'P0001'; END IF;
  IF OLD.status <> 'PENDING' AND NEW.attempts <> OLD.attempts THEN RAISE EXCEPTION 'coordinator: attempts only advance while an event is PENDING' USING ERRCODE = 'P0001'; END IF;
  IF OLD.status = 'DISPATCHED' AND NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at THEN RAISE EXCEPTION 'coordinator: a dispatched outbox event stays dispatched' USING ERRCODE = 'P0001'; END IF;
  IF NEW.attempts < OLD.attempts OR NEW.attempts > OLD.attempts + 1 THEN RAISE EXCEPTION 'coordinator: attempts advance by one at a time' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END
$f$;

-- Checked at COMMIT: a run is DECIDED / REJECTED if and only if its matching decision event exists, and a late-refusal event only exists for a DECIDED run.
CREATE FUNCTION ${S}.run_outbox_pairing() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  r pg_catalog.record;
  have pg_catalog.text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    -- Best-effort re-check of the lease when the deferred trigger fires (normally at COMMIT): it stops a CARELESS worker that kept its transaction open past its lease. It is NOT a guarantee against a hostile one: any session may run SET CONSTRAINTS ... IMMEDIATE, which fires this trigger early, while the lease is still live.
    IF TG_OP = 'UPDATE' AND NEW.state = 'DECIDED' AND OLD.state <> 'DECIDED' AND NOT EXISTS (
         SELECT 1 FROM ${S}.claims c WHERE c.run_id = NEW.run_id AND c.fencing_epoch = NEW.decided_fencing_epoch AND NOT c.released AND c.lease_expires_at > clock_timestamp()) THEN
      RAISE EXCEPTION 'the claim expired or was released before the decision was committed (run %)', NEW.run_id USING ERRCODE = 'CR001', DETAIL = 'CLAIM_EXPIRED';
    END IF;
    SELECT x.run_id, x.state INTO r FROM ${S}.runs x WHERE x.run_id = NEW.run_id;
    SELECT o.kind INTO have FROM ${S}.outbox o WHERE o.run_id = NEW.run_id AND o.kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED');
    IF (r.state = 'DECIDED' AND have IS DISTINCT FROM 'RUN_APPROVED_DECIDED') OR (r.state = 'REJECTED' AND have IS DISTINCT FROM 'RUN_REJECTED')
       OR (r.state NOT IN ('DECIDED','REJECTED') AND have IS NOT NULL) THEN
      RAISE EXCEPTION 'coordinator: run % is % but its decision event is %', r.run_id, r.state, coalesce(have, 'missing') USING ERRCODE = 'P0001';
    END IF;
  ELSE
    SELECT x.run_id, x.state INTO r FROM ${S}.runs x WHERE x.run_id = NEW.run_id;
    IF (NEW.kind = 'RUN_APPROVED_DECIDED' AND r.state <> 'DECIDED') OR (NEW.kind = 'RUN_REJECTED' AND r.state <> 'REJECTED') OR (NEW.kind IN ('RUN_LATE_REFUSAL','RUN_LATE_REVOCATION') AND r.state <> 'DECIDED') THEN
      RAISE EXCEPTION 'coordinator: outbox event % for run % which is %', NEW.kind, r.run_id, r.state USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NULL;
END
$f$;

CREATE TRIGGER runs_guard BEFORE INSERT OR UPDATE ON ${S}.runs FOR EACH ROW EXECUTE FUNCTION ${S}.runs_guard();
CREATE TRIGGER runs_no_delete BEFORE DELETE ON ${S}.runs FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER runs_no_truncate BEFORE TRUNCATE ON ${S}.runs FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER decisions_guard BEFORE INSERT ON ${S}.decisions FOR EACH ROW EXECUTE FUNCTION ${S}.decisions_guard();
CREATE TRIGGER decisions_append_only BEFORE UPDATE OR DELETE ON ${S}.decisions FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER decisions_no_truncate BEFORE TRUNCATE ON ${S}.decisions FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER claims_guard BEFORE INSERT OR UPDATE ON ${S}.claims FOR EACH ROW EXECUTE FUNCTION ${S}.claims_guard();
CREATE TRIGGER claims_no_delete BEFORE DELETE ON ${S}.claims FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER claims_no_truncate BEFORE TRUNCATE ON ${S}.claims FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER outbox_history_append_only BEFORE UPDATE OR DELETE ON ${S}.outbox_history FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER outbox_history_no_truncate BEFORE TRUNCATE ON ${S}.outbox_history FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER outbox_guard BEFORE INSERT OR UPDATE ON ${S}.outbox FOR EACH ROW EXECUTE FUNCTION ${S}.outbox_guard();
CREATE TRIGGER outbox_no_delete BEFORE DELETE ON ${S}.outbox FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER outbox_no_truncate BEFORE TRUNCATE ON ${S}.outbox FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER config_no_truncate BEFORE TRUNCATE ON ${S}.config FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER schema_info_no_truncate BEFORE TRUNCATE ON ${S}.schema_info FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER config_frozen BEFORE UPDATE OR DELETE ON ${S}.config FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER schema_info_frozen BEFORE UPDATE OR DELETE ON ${S}.schema_info FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE CONSTRAINT TRIGGER runs_outbox_pairing AFTER INSERT OR UPDATE ON ${S}.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();
CREATE CONSTRAINT TRIGGER outbox_run_pairing AFTER INSERT ON ${S}.outbox DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- THE API: SECURITY DEFINER functions. Each locks the run row first (one lock order), validates, applies, and returns what it did.

CREATE FUNCTION ${S}.create_run(p_run text, p_requester text)
RETURNS TABLE (out_state text, out_version bigint, out_created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_actor(p_requester, 'requester id');
  INSERT INTO ${S}.runs (run_id, requested_by, state) VALUES (p_run, p_requester, 'PENDING') ON CONFLICT (run_id) DO NOTHING RETURNING * INTO r;
  IF FOUND THEN
    RETURN QUERY SELECT r.state, r.version, true;
    RETURN;
  END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF r.requested_by <> p_requester THEN PERFORM ${S}.fail('RUN_EXISTS', 'a run with this id already exists'); END IF;
  RETURN QUERY SELECT r.state, r.version, false;
END
$f$;

CREATE FUNCTION ${S}.request_approval(p_run text, p_actor text, p_sensitivity text, p_required integer, p_expected bigint, p_action_digest text)
RETURNS TABLE (out_state text, out_version bigint, out_required smallint, out_sensitivity text, out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
  minimum pg_catalog.int4;
  req pg_catalog.int4;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_actor(p_actor, 'actor id');
  PERFORM ${S}.require_digest(p_action_digest);
  IF p_sensitivity IS NULL OR p_sensitivity NOT IN ('ORDINARY','SENSITIVE') THEN PERFORM ${S}.fail('INVALID_INPUT', 'sensitivity must be ORDINARY or SENSITIVE'); END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;
  IF r.requested_by <> p_actor THEN PERFORM ${S}.fail('NOT_REQUESTER', 'only the requester of a run may request its approval'); END IF;
  minimum := CASE p_sensitivity WHEN 'SENSITIVE' THEN 2 ELSE (SELECT c.ordinary_min FROM ${S}.config c) END;
  req := coalesce(p_required, minimum);
  IF req NOT IN (1, 2) THEN PERFORM ${S}.fail('INVALID_INPUT', 'requiredApprovals must be 1 or 2'); END IF;
  IF req < minimum THEN PERFORM ${S}.fail('POLICY_MISMATCH', 'fewer approvers than the policy minimum for this sensitivity'); END IF;
  IF r.state <> 'PENDING' THEN
    IF r.sensitivity IS NOT DISTINCT FROM p_sensitivity AND r.required_approvals IS NOT DISTINCT FROM req::pg_catalog.int2 AND r.action_digest IS NOT DISTINCT FROM p_action_digest THEN
      RETURN QUERY SELECT r.state, r.version, r.required_approvals, r.sensitivity, true; -- a retry of the SAME request: the caller must read the state (the run may have moved on, e.g. been aborted)
      RETURN;
    END IF;
    PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'approval cannot be requested again for this run');
  END IF;
  IF p_expected IS NOT NULL AND p_expected <> r.version THEN PERFORM ${S}.fail('VERSION_CONFLICT', 'the run changed since it was read'); END IF;
  UPDATE ${S}.runs SET state = 'AWAITING_APPROVAL', version = version + 1, required_approvals = req, sensitivity = p_sensitivity, action_digest = p_action_digest WHERE run_id = p_run RETURNING * INTO r;
  RETURN QUERY SELECT r.state, r.version, r.required_approvals, r.sensitivity, false;
END
$f$;

CREATE FUNCTION ${S}.abort_run(p_run text, p_actor text, p_reason text, p_expected bigint)
RETURNS TABLE (out_state text, out_version bigint, out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_actor(p_actor, 'actor id');
  IF p_reason IS NOT NULL AND char_length(p_reason) > 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'reason is too long'); END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;
  IF r.requested_by <> p_actor THEN PERFORM ${S}.fail('NOT_REQUESTER', 'only the requester of a run may abort it'); END IF;
  IF r.state = 'ABORTED' THEN RETURN QUERY SELECT r.state, r.version, true; RETURN; END IF;
  IF r.state IN ('REJECTED','DECIDED') THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'the run is already terminal'); END IF;
  IF p_expected IS NOT NULL AND p_expected <> r.version THEN PERFORM ${S}.fail('VERSION_CONFLICT', 'the run changed since it was read'); END IF;
  UPDATE ${S}.runs SET state = 'ABORTED', version = version + 1, aborted_by = p_actor, abort_reason = p_reason WHERE run_id = p_run RETURNING * INTO r;
  RETURN QUERY SELECT r.state, r.version, false;
END
$f$;

CREATE FUNCTION ${S}.record_decision(p_run text, p_decision text, p_kind text, p_reviewer text, p_reason text, p_expected bigint)
RETURNS TABLE (out_applied boolean, out_disposition text, out_late_refusal boolean, out_replay boolean, out_state text, out_version bigint, out_event_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
  prior ${S}.decisions%ROWTYPE;
  n_refusals pg_catalog.int4;
  n_noapplied pg_catalog.int4;
  n_applied pg_catalog.int4;
  active pg_catalog.int4;
  has_active pg_catalog.bool;
  v_applied pg_catalog.bool := false;
  v_disp pg_catalog.text;
  v_next pg_catalog.text;
  v_late pg_catalog.bool;
  v_signal pg_catalog.bool;
  v_event pg_catalog.text;
  v_payload pg_catalog.jsonb;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_name(p_decision, 'decision id');
  PERFORM ${S}.require_actor(p_reviewer, 'reviewer id');
  IF p_kind IS NULL OR p_kind NOT IN ('APPROVE','REJECT','REVOKE') THEN PERFORM ${S}.fail('INVALID_INPUT', 'kind must be APPROVE, REJECT or REVOKE'); END IF;
  IF p_reason IS NOT NULL AND char_length(p_reason) > 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'reason is too long'); END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;

  SELECT * INTO prior FROM ${S}.decisions d WHERE d.run_id = p_run AND d.decision_id = p_decision;
  IF FOUND THEN
    IF prior.kind <> p_kind OR prior.reviewer_id <> p_reviewer OR prior.reason IS DISTINCT FROM p_reason THEN
      PERFORM ${S}.fail('DECISION_ID_REUSED', 'this decision id was recorded for a different decision');
    END IF;
    RETURN QUERY SELECT prior.applied, prior.disposition, (prior.kind = 'REJECT' AND NOT prior.applied), true, r.state, r.version,
      (SELECT o.event_id FROM ${S}.outbox o WHERE o.run_id = p_run AND
         ((prior.kind = 'REJECT' AND prior.applied AND o.kind = 'RUN_REJECTED')
          OR (prior.kind = 'REJECT' AND NOT prior.applied AND o.event_id = ${S}.late_refusal_event_id(p_run, p_decision))
          OR (prior.kind = 'REVOKE' AND NOT prior.applied AND o.event_id = ${S}.late_revocation_event_id(p_run, p_decision))));
    RETURN;
  END IF;
  -- A refusal is never bounced by a stale version: it is evaluated against the CURRENT state, whatever the caller last read.
  IF p_expected IS NOT NULL AND p_kind <> 'REJECT' AND p_expected <> r.version THEN PERFORM ${S}.fail('VERSION_CONFLICT', 'the run changed since it was read'); END IF;

  active := ${S}.active_approvals(p_run);
  has_active := EXISTS (SELECT 1 FROM ${S}.active_approver_ids(p_run) a(id) WHERE a.id = p_reviewer);
  v_next := r.state;
  IF r.state = 'PENDING' THEN
    IF p_kind = 'REJECT' THEN v_applied := true; v_next := 'REJECTED'; ELSE v_disp := 'NOT_APPLIED:APPROVAL_NOT_REQUESTED'; END IF;
  ELSIF r.state = 'REJECTED' THEN v_disp := 'NOT_APPLIED:RUN_ALREADY_REJECTED';
  ELSIF r.state = 'DECIDED' THEN v_disp := 'NOT_APPLIED:RUN_ALREADY_DECIDED';
  ELSIF r.state = 'ABORTED' THEN v_disp := 'NOT_APPLIED:RUN_ABORTED';
  ELSIF p_kind = 'REJECT' THEN v_applied := true; v_next := 'REJECTED';
  ELSIF p_kind = 'APPROVE' THEN
    IF p_reviewer = r.requested_by THEN v_disp := 'NOT_APPLIED:REQUESTER_CANNOT_APPROVE';
    ELSIF has_active THEN v_disp := 'NOT_APPLIED:ALREADY_APPROVED';
    ELSIF active >= ${L.maxActiveApprovals} THEN v_disp := 'NOT_APPLIED:APPROVER_LIMIT';
    ELSE v_applied := true; v_next := CASE WHEN active + 1 >= r.required_approvals THEN 'APPROVED' ELSE 'AWAITING_APPROVAL' END;
    END IF;
  ELSIF NOT has_active THEN v_disp := 'NOT_APPLIED:NO_ACTIVE_APPROVAL';
  ELSE v_applied := true; v_next := CASE WHEN active - 1 >= r.required_approvals THEN 'APPROVED' ELSE 'AWAITING_APPROVAL' END;
  END IF;
  IF v_applied THEN v_disp := 'APPLIED'; END IF;
  v_late := p_kind = 'REJECT' AND NOT v_applied;
  -- A SIGNAL is a refusal, or a revocation by an approver, that arrives after the decision. It must never be lost and never fail: it raises a latch on the run (counters, not rows) that a dispatcher reads.
  v_signal := (p_kind = 'REJECT' AND r.state = 'DECIDED') OR (p_kind = 'REVOKE' AND r.state = 'DECIDED' AND has_active);

  -- Three SEPARATE row budgets, so that nothing can crowd out a decision that matters: refusals (100), rows that were NOT applied (1000: the sink for spam and late attempts) and applied approvals/revocations
  -- (1000). Flooding the sink never blocks an applied decision, and no budget can block a refusal. A SIGNAL (see above) that finds its budget exhausted still raises the latch (no row, no event,
  -- an explicit NOT_RECORDED answer); anything else is an explicit DECISION_LIMIT error and records nothing.
  SELECT count(*) FILTER (WHERE d.kind = 'REJECT'), count(*) FILTER (WHERE d.kind <> 'REJECT' AND NOT d.applied), count(*) FILTER (WHERE d.kind <> 'REJECT' AND d.applied)
    INTO n_refusals, n_noapplied, n_applied FROM ${S}.decisions d WHERE d.run_id = p_run;
  IF p_kind = 'REJECT' AND n_refusals >= ${L.maxRefusals} THEN
    IF v_signal THEN
      UPDATE ${S}.runs SET late_refusal_count = late_refusal_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
    END IF;
    RETURN QUERY SELECT false, 'NOT_RECORDED:REFUSAL_BUDGET_EXHAUSTED'::pg_catalog.text, true, false, r.state, r.version, NULL::pg_catalog.text;
    RETURN;
  ELSIF p_kind = 'REVOKE' AND v_signal AND n_noapplied >= ${L.maxDecisions} THEN
    UPDATE ${S}.runs SET late_revocation_count = late_revocation_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
    RETURN QUERY SELECT false, 'NOT_RECORDED:REVOCATION_BUDGET_EXHAUSTED'::pg_catalog.text, false, false, r.state, r.version, NULL::pg_catalog.text;
    RETURN;
  ELSIF p_kind <> 'REJECT' AND NOT v_applied AND n_noapplied >= ${L.maxDecisions} THEN
    PERFORM ${S}.fail('DECISION_LIMIT', 'too many decisions recorded for this run');
  ELSIF p_kind <> 'REJECT' AND v_applied AND n_applied >= ${L.maxDecisions} THEN
    PERFORM ${S}.fail('DECISION_LIMIT', 'too many decisions recorded for this run');
  END IF;

  INSERT INTO ${S}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, reason, applied, disposition, state_before, state_after)
  VALUES (p_run, p_decision, p_kind, p_reviewer, 'HOST_ASSERTED', p_reason, v_applied, v_disp, r.state, v_next);

  IF v_applied AND v_next = 'REJECTED' THEN
    -- The refusal and its outbox event are ONE transition. The payload is small by construction (no approver list): a valid refusal never fails for the number of earlier approvals.
    v_event := ${S}.decision_event_id(p_run, 'RUN_REJECTED');
    v_payload := jsonb_build_object('runId', p_run, 'outcome', 'REJECTED', 'decisionId', p_decision, 'rejectedBy', p_reviewer, 'rejectedByAssurance', 'HOST_ASSERTED', 'reason', p_reason, 'requestedBy', r.requested_by,
      'actionDigest', r.action_digest, 'requiredApprovals', r.required_approvals, 'stateWhenRefused', r.state, 'activeApprovalCount', active);
    INSERT INTO ${S}.outbox (event_id, run_id, kind, payload) VALUES (v_event, p_run, 'RUN_REJECTED', v_payload);
    UPDATE ${S}.runs SET state = 'REJECTED', outcome = 'REJECTED', version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
  ELSIF v_applied THEN
    UPDATE ${S}.runs SET state = v_next, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
  ELSIF v_late AND r.state = 'DECIDED' THEN
    -- A refusal after the decision cannot undo anything: it is recorded durably as its OWN event, and says so.
    v_event := ${S}.late_refusal_event_id(p_run, p_decision);
    v_payload := jsonb_build_object('runId', p_run, 'outcome', 'LATE_REFUSAL', 'decisionId', p_decision, 'rejectedBy', p_reviewer, 'rejectedByAssurance', 'HOST_ASSERTED', 'reason', p_reason, 'requestedBy', r.requested_by,
      'actionDigest', r.action_digest, 'runOutcome', r.outcome, 'decidedFencingEpoch', r.decided_fencing_epoch, 'cancelsEffect', false);
    INSERT INTO ${S}.outbox (event_id, run_id, kind, payload) VALUES (v_event, p_run, 'RUN_LATE_REFUSAL', v_payload);
    UPDATE ${S}.runs SET late_refusal_count = late_refusal_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
  ELSIF p_kind = 'REVOKE' AND r.state = 'DECIDED' AND has_active THEN
    -- An approver withdraws after the decision: the approvers recorded in the decision event are a snapshot, so the withdrawal gets its own durable event.
    v_event := ${S}.late_revocation_event_id(p_run, p_decision);
    v_payload := jsonb_build_object('runId', p_run, 'outcome', 'LATE_REVOCATION', 'decisionId', p_decision, 'revokedBy', p_reviewer, 'revokedByAssurance', 'HOST_ASSERTED', 'reason', p_reason, 'requestedBy', r.requested_by,
      'actionDigest', r.action_digest, 'runOutcome', r.outcome, 'decidedFencingEpoch', r.decided_fencing_epoch, 'cancelsEffect', false);
    INSERT INTO ${S}.outbox (event_id, run_id, kind, payload) VALUES (v_event, p_run, 'RUN_LATE_REVOCATION', v_payload);
    UPDATE ${S}.runs SET late_revocation_count = late_revocation_count + 1, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
  END IF;
  RETURN QUERY SELECT v_applied, v_disp, v_late, false, r.state, r.version, v_event;
END
$f$;

CREATE FUNCTION ${S}.claim_run(p_run text, p_worker text, p_token text, p_lease_ms integer)
RETURNS TABLE (out_epoch bigint, out_lease timestamptz, out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
  c pg_catalog.record;
  v_live pg_catalog.bool;
  v_hash pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_name(p_worker, 'worker id');
  PERFORM ${S}.require_token(p_token);
  v_hash := ${S}.token_hash(p_token);
  IF p_lease_ms IS NULL OR p_lease_ms < ${L.minLeaseMs} OR p_lease_ms > ${L.maxLeaseMs} THEN PERFORM ${S}.fail('INVALID_INPUT', 'lease duration out of bounds'); END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;
  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('NOT_CLAIMABLE', 'only an APPROVED run can be claimed'); END IF;
  SELECT cl.worker_id, cl.claim_token_hash, cl.fencing_epoch, cl.lease_expires_at, cl.released INTO c FROM ${S}.claims cl WHERE cl.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO ${S}.claims (run_id, worker_id, claim_token_hash, fencing_epoch, lease_expires_at)
    VALUES (p_run, p_worker, v_hash, 1, clock_timestamp() + make_interval(secs => p_lease_ms / 1000.0));
    RETURN QUERY SELECT cl.fencing_epoch, cl.lease_expires_at, false FROM ${S}.claims cl WHERE cl.run_id = p_run;
    RETURN;
  END IF;
  v_live := NOT c.released AND c.lease_expires_at > clock_timestamp();
  IF v_live THEN
    -- A retry of the SAME claim (same worker AND same secret token) gets its claim back; anything else is refused. Two processes sharing a worker id do not share a claim.
    IF c.worker_id = p_worker AND c.claim_token_hash = v_hash THEN RETURN QUERY SELECT c.fencing_epoch, c.lease_expires_at, true; RETURN; END IF;
    PERFORM ${S}.fail('CLAIM_HELD', 'the run is claimed by another holder');
  END IF;
  UPDATE ${S}.claims SET worker_id = p_worker, claim_token_hash = v_hash, fencing_epoch = fencing_epoch + 1, released = false,
    lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_ms / 1000.0) WHERE run_id = p_run AND fencing_epoch = c.fencing_epoch;
  RETURN QUERY SELECT cl.fencing_epoch, cl.lease_expires_at, false FROM ${S}.claims cl WHERE cl.run_id = p_run;
END
$f$;

CREATE FUNCTION ${S}.renew_claim(p_run text, p_worker text, p_epoch bigint, p_token text, p_lease_ms integer)
RETURNS TABLE (out_lease timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
  c pg_catalog.record;
  v_hash pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_name(p_worker, 'worker id');
  PERFORM ${S}.require_token(p_token);
  v_hash := ${S}.token_hash(p_token);
  IF p_lease_ms IS NULL OR p_lease_ms < ${L.minLeaseMs} OR p_lease_ms > ${L.maxLeaseMs} THEN PERFORM ${S}.fail('INVALID_INPUT', 'lease duration out of bounds'); END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;
  SELECT cl.worker_id, cl.claim_token_hash, cl.fencing_epoch, cl.lease_expires_at, cl.released INTO c FROM ${S}.claims cl WHERE cl.run_id = p_run FOR UPDATE;
  IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> v_hash THEN PERFORM ${S}.fail('STALE_FENCING', 'not the current claim of this run'); END IF;
  IF c.released OR c.lease_expires_at <= clock_timestamp() THEN PERFORM ${S}.fail('CLAIM_EXPIRED', 'the claim expired or was released'); END IF;
  -- A run that can no longer be decided (refused, aborted, revoked back to awaiting approval) tells its worker to stop.
  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'the run is no longer approved: stop working on it'); END IF;
  UPDATE ${S}.claims SET lease_expires_at = greatest(lease_expires_at, clock_timestamp() + make_interval(secs => p_lease_ms / 1000.0)) WHERE run_id = p_run AND fencing_epoch = p_epoch;
  RETURN QUERY SELECT cl.lease_expires_at FROM ${S}.claims cl WHERE cl.run_id = p_run;
END
$f$;

CREATE FUNCTION ${S}.release_claim(p_run text, p_worker text, p_epoch bigint, p_token text)
RETURNS TABLE (out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
  c pg_catalog.record;
  v_hash pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_name(p_worker, 'worker id');
  PERFORM ${S}.require_token(p_token);
  v_hash := ${S}.token_hash(p_token);
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;
  SELECT cl.worker_id, cl.claim_token_hash, cl.fencing_epoch, cl.released INTO c FROM ${S}.claims cl WHERE cl.run_id = p_run FOR UPDATE;
  IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> v_hash THEN PERFORM ${S}.fail('STALE_FENCING', 'not the current claim of this run'); END IF;
  IF c.released THEN RETURN QUERY SELECT true; RETURN; END IF;
  UPDATE ${S}.claims SET released = true WHERE run_id = p_run AND fencing_epoch = p_epoch;
  RETURN QUERY SELECT false;
END
$f$;

-- The worker supplies the ACTION it is about to perform (opaque text, the exact bytes whose sha-256 was fixed when approval was requested) and an opaque result. The database refuses a completion
-- whose action does not hash to the digest the approvers were asked about: a worker cannot decide a run with another action than the approved one. It does NOT prove that the approvers saw it.
CREATE FUNCTION ${S}.complete_decision(p_run text, p_worker text, p_epoch bigint, p_token text, p_action text, p_result jsonb)
RETURNS TABLE (out_state text, out_version bigint, out_event_id text, out_seq bigint, out_payload jsonb, out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  r ${S}.runs%ROWTYPE;
  c pg_catalog.record;
  o ${S}.outbox%ROWTYPE;
  v_payload pg_catalog.jsonb;
  v_hash pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_name(p_run, 'run id');
  PERFORM ${S}.require_name(p_worker, 'worker id');
  PERFORM ${S}.require_token(p_token);
  v_hash := ${S}.token_hash(p_token);
  IF p_action IS NULL OR octet_length(p_action) > ${L.maxPayloadBytes} THEN PERFORM ${S}.fail('INVALID_INPUT', 'action is missing or too large'); END IF;
  IF octet_length(coalesce(p_result, 'null'::pg_catalog.jsonb)::pg_catalog.text) > ${L.maxPayloadBytes} THEN PERFORM ${S}.fail('INVALID_INPUT', 'result is too large'); END IF;
  SELECT * INTO r FROM ${S}.runs x WHERE x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('RUN_NOT_FOUND', 'run not found'); END IF;
  SELECT cl.worker_id, cl.claim_token_hash, cl.fencing_epoch, cl.lease_expires_at, cl.released INTO c FROM ${S}.claims cl WHERE cl.run_id = p_run FOR SHARE;
  IF NOT FOUND OR c.fencing_epoch <> p_epoch OR c.worker_id <> p_worker OR c.claim_token_hash <> v_hash THEN PERFORM ${S}.fail('STALE_FENCING', 'not the current claim of this run'); END IF;
  IF r.action_digest IS DISTINCT FROM ${S}.action_hash(p_action) THEN PERFORM ${S}.fail('ACTION_MISMATCH', 'the action is not the one whose digest was approved'); END IF;
  v_payload := ${S}.approved_payload(p_run, r.required_approvals, r.action_digest, r.requested_by, p_epoch, p_result);
  IF r.state = 'DECIDED' THEN
    -- A retry by the very holder that decided: same epoch, same worker, same secret token, same action, same result.
    -- (No separate check that p_epoch is the epoch that decided: while DECIDED no claim operation can change the claims row's epoch (claims_guard needs an APPROVED run for a new epoch), and p_epoch was just matched against it.)
    SELECT * INTO o FROM ${S}.outbox x WHERE x.run_id = p_run AND x.kind = 'RUN_APPROVED_DECIDED';
    IF NOT FOUND OR o.payload <> v_payload THEN PERFORM ${S}.fail('PAYLOAD_MISMATCH', 'the run was already decided with a different result'); END IF;
    RETURN QUERY SELECT r.state, r.version, o.event_id, o.seq, o.payload, true;
    RETURN;
  END IF;
  IF c.released OR c.lease_expires_at <= clock_timestamp() THEN PERFORM ${S}.fail('CLAIM_EXPIRED', 'the claim expired or was released'); END IF;
  IF r.state <> 'APPROVED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only an APPROVED run can be decided'); END IF;
  INSERT INTO ${S}.outbox (event_id, run_id, kind, payload) VALUES (${S}.decision_event_id(p_run, 'RUN_APPROVED_DECIDED'), p_run, 'RUN_APPROVED_DECIDED', v_payload) RETURNING * INTO o;
  UPDATE ${S}.runs SET state = 'DECIDED', outcome = 'APPROVED', decided_fencing_epoch = p_epoch, version = version + 1 WHERE run_id = p_run RETURNING * INTO r;
  RETURN QUERY SELECT r.state, r.version, o.event_id, o.seq, o.payload, false;
END
$f$;

CREATE FUNCTION ${S}.outbox_status_change(p_event text, p_to text, p_actor text, p_note text) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  o ${S}.outbox%ROWTYPE;
BEGIN
  SELECT * INTO o FROM ${S}.outbox x WHERE x.event_id = p_event FOR UPDATE;
  INSERT INTO ${S}.outbox_history (event_id, from_status, to_status, actor, note, attempts_then) VALUES (p_event, o.status, p_to, p_actor, p_note, o.attempts);
  UPDATE ${S}.outbox SET status = p_to, dispatched_at = CASE WHEN p_to = 'DISPATCHED' THEN clock_timestamp() ELSE dispatched_at END WHERE event_id = p_event;
END
$f$;

-- Records a delivery ATTEMPT (before acting). A decision contested after the fact cannot be attempted any more (atomic with the signal: the signal holds the run lock, this reads it under a share lock);
-- the events about late signals themselves stay deliverable. An UNCERTAIN event must be resolved first; a CANCELLED or resolved one is final.
CREATE FUNCTION ${S}.outbox_record_attempt(p_event text) RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  n pg_catalog.int4;
  o pg_catalog.record;
  r pg_catalog.record;
BEGIN
  PERFORM ${S}.require_read_committed();
  SELECT x.run_id, x.kind, x.status, x.attempts INTO o FROM ${S}.outbox x WHERE x.event_id = p_event;
  IF NOT FOUND THEN PERFORM ${S}.fail('EVENT_NOT_FOUND', 'no such outbox event'); END IF;
  -- Run row first (the lock order of every other function), then the event.
  SELECT x.late_refusal_count, x.late_revocation_count INTO r FROM ${S}.runs x WHERE x.run_id = o.run_id FOR SHARE;
  IF o.kind = 'RUN_APPROVED_DECIDED' AND o.status = 'PENDING' AND (r.late_refusal_count > 0 OR r.late_revocation_count > 0) THEN
    PERFORM ${S}.fail('BLOCKED_BY_LATE_SIGNAL', 'the decision was contested after it was taken: do not act on it');
  END IF;
  SELECT x.status, x.attempts INTO o FROM ${S}.outbox x WHERE x.event_id = p_event FOR UPDATE; -- re-read under the lock: the status may have moved
  IF o.status = 'DISPATCHED' THEN RETURN o.attempts; END IF;
  IF o.status = 'UNCERTAIN' THEN PERFORM ${S}.fail('UNCERTAIN_EVENT', 'a delivery of unknown outcome must be resolved before another attempt'); END IF;
  IF o.status <> 'PENDING' THEN PERFORM ${S}.fail('NOT_PENDING', 'this event is final and will not be attempted'); END IF;
  UPDATE ${S}.outbox SET attempts = attempts + 1 WHERE event_id = p_event RETURNING attempts INTO n;
  RETURN n;
END
$f$;

-- Confirms a delivery. Allowed after an attempt, or to confirm an UNCERTAIN one. Never refused because of a late signal: a delivered effect is a fact, and hiding it would invite a second delivery.
CREATE FUNCTION ${S}.outbox_mark_dispatched(p_event text, p_actor text, p_note text) RETURNS pg_catalog.bool
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  o ${S}.outbox%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_actor(p_actor, 'actor id');
  IF p_note IS NOT NULL AND char_length(p_note) > 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'note is too long'); END IF;
  SELECT * INTO o FROM ${S}.outbox x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('EVENT_NOT_FOUND', 'no such outbox event'); END IF;
  IF o.status = 'DISPATCHED' THEN RETURN true; END IF;
  IF o.status IN ('CANCELLED','RESOLVED_NOT_DELIVERED') THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'this event was closed as not delivered'); END IF;
  IF o.status = 'PENDING' AND o.attempts < 1 THEN PERFORM ${S}.fail('NO_ATTEMPT', 'an event is dispatched after at least one recorded attempt'); END IF;
  PERFORM ${S}.outbox_status_change(p_event, 'DISPATCHED', p_actor, p_note);
  RETURN false;
END
$f$;

-- Withdraws an event while NO attempt is recorded (the database cannot know about a dispatcher that acted without recording one), e.g. a contested decision that the dispatcher will not act on.
CREATE FUNCTION ${S}.outbox_cancel(p_event text, p_actor text, p_reason text) RETURNS pg_catalog.bool
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  o ${S}.outbox%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_actor(p_actor, 'actor id');
  IF p_reason IS NULL OR char_length(p_reason) < 3 OR char_length(p_reason) > 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'a reason of 3 to 2000 characters is required'); END IF;
  SELECT * INTO o FROM ${S}.outbox x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('EVENT_NOT_FOUND', 'no such outbox event'); END IF;
  IF o.status = 'CANCELLED' THEN RETURN true; END IF;
  IF o.status <> 'PENDING' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only a PENDING event can be cancelled'); END IF;
  IF o.attempts > 0 THEN PERFORM ${S}.fail('ATTEMPTED_EVENT', 'an event that was attempted cannot be cancelled: mark its delivery uncertain'); END IF;
  PERFORM ${S}.outbox_status_change(p_event, 'CANCELLED', p_actor, p_reason);
  RETURN false;
END
$f$;

-- Says: "I attempted this delivery and I do not know whether it happened". Never undone by a retry or a cancellation.
CREATE FUNCTION ${S}.outbox_mark_uncertain(p_event text, p_actor text, p_reason text) RETURNS pg_catalog.bool
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  o ${S}.outbox%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_actor(p_actor, 'actor id');
  IF p_reason IS NULL OR char_length(p_reason) < 3 OR char_length(p_reason) > 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'a reason of 3 to 2000 characters is required'); END IF;
  SELECT * INTO o FROM ${S}.outbox x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('EVENT_NOT_FOUND', 'no such outbox event'); END IF;
  IF o.status = 'UNCERTAIN' THEN RETURN true; END IF;
  IF o.status <> 'PENDING' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only a PENDING event can become uncertain'); END IF;
  IF o.attempts < 1 THEN PERFORM ${S}.fail('NO_ATTEMPT', 'nothing was attempted: cancel the event instead'); END IF;
  PERFORM ${S}.outbox_status_change(p_event, 'UNCERTAIN', p_actor, p_reason);
  RETURN false;
END
$f$;

-- The audited, controlled administrative closure of an UNCERTAIN delivery (operator role only). It does not rewrite anything: the UNCERTAIN period stays in outbox_history, with who closed it, how and on what
-- stated evidence. The evidence is a statement of the operator, which nothing here can check.
CREATE FUNCTION ${S}.outbox_resolve_uncertain(p_event text, p_resolution text, p_actor text, p_evidence text) RETURNS pg_catalog.bool
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  o ${S}.outbox%ROWTYPE;
  v_to pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_actor(p_actor, 'actor id');
  IF p_resolution IS NULL OR p_resolution NOT IN ('DELIVERED','NOT_DELIVERED') THEN PERFORM ${S}.fail('INVALID_INPUT', 'resolution must be DELIVERED or NOT_DELIVERED'); END IF;
  IF p_evidence IS NULL OR char_length(p_evidence) < 10 OR char_length(p_evidence) > 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'evidence of 10 to 2000 characters is required'); END IF;
  v_to := CASE p_resolution WHEN 'DELIVERED' THEN 'DISPATCHED' ELSE 'RESOLVED_NOT_DELIVERED' END;
  SELECT * INTO o FROM ${S}.outbox x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('EVENT_NOT_FOUND', 'no such outbox event'); END IF;
  IF o.status = v_to THEN RETURN true; END IF;
  IF o.status <> 'UNCERTAIN' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only an UNCERTAIN event can be resolved'); END IF;
  PERFORM ${S}.outbox_status_change(p_event, v_to, p_actor, p_evidence);
  RETURN false;
END
$f$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${S} FROM PUBLIC;
RESET ROLE;
`;
}

/** The functions each role family may call (and nothing else). */
export const ROLE_FUNCTIONS = {
  requester: ["create_run(text, text)", "request_approval(text, text, text, integer, bigint, text)", "abort_run(text, text, text, bigint)"],
  reviewer: ["record_decision(text, text, text, text, text, bigint)"],
  worker: ["claim_run(text, text, text, integer)", "renew_claim(text, text, bigint, text, integer)", "release_claim(text, text, bigint, text)", "complete_decision(text, text, bigint, text, text, jsonb)"],
  dispatcher: ["outbox_record_attempt(text)", "outbox_mark_dispatched(text, text, text)", "outbox_cancel(text, text, text)", "outbox_mark_uncertain(text, text, text)"],
  operator: ["outbox_resolve_uncertain(text, text, text, text)"],
} as const;
export type CoordinatorRoleFamily = keyof typeof ROLE_FUNCTIONS | "reader";
export interface CoordinatorRoles {
  readonly requester: string;
  readonly reviewer: string;
  readonly worker: string;
  readonly dispatcher: string;
  readonly operator: string;
  readonly reader: string;
}

/**
 * Grants. Five DISTINCT roles, none of them the owner, none "public": a role can call the functions of its own family and read the tables — nothing else. The tables carry
 * no INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER privilege for anyone but the owner, and no sequence is granted at all.
 */
export function coordinatorGrantsSql(schema: string, owner: string, roles: CoordinatorRoles): string {
  const S = assertIdentifier(schema, "schema name");
  assertIdentifier(owner, "owner role");
  const names = Object.values(roles).map((r) => assertIdentifier(r, "role name"));
  if (new Set([...names, owner]).size !== names.length + 1) throw new Error("the owner and the six application roles must all be distinct roles");
  // Defaults for sessions of the application roles (the store overrides them per call; a session may change them, so they bound a careless caller, not a hostile one).
  const lines = names.map((role) => `ALTER ROLE ${role} SET lock_timeout = '5s'; ALTER ROLE ${role} SET statement_timeout = '15s'; ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '30s';`);
  lines.push(`SET LOCAL ROLE ${owner};`);
  // SELECT on every table EXCEPT the claim token hash: that column is a bearer credential's digest and no application role may read it.
  for (const role of names) lines.push(`GRANT USAGE ON SCHEMA ${S} TO ${role};`, `GRANT SELECT ON ${S}.schema_info, ${S}.config, ${S}.runs, ${S}.decisions, ${S}.outbox, ${S}.outbox_history TO ${role};`,
    `GRANT SELECT (run_id, worker_id, fencing_epoch, lease_expires_at, released, updated_at) ON ${S}.claims TO ${role};`);
  for (const family of ["requester", "reviewer", "worker", "dispatcher", "operator"] as const) for (const fn of ROLE_FUNCTIONS[family]) lines.push(`GRANT EXECUTE ON FUNCTION ${S}.${fn} TO ${roles[family]};`);
  lines.push("RESET ROLE;");
  return lines.join("\n");
}
