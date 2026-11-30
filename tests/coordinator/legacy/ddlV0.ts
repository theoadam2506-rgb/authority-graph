/**
 * CONTROL FIXTURE — DO NOT USE. This is the schema of the first draft of PR #51 (commit fa5fa02), kept verbatim ONLY so that the exploit tests can show that the attacks
 * reported by the independent reviews really worked against it (they succeed here) and are refused by the current schema (tests/coordinator/exploits.test.ts).
 */
/**
 * Durable coordinator — the SQL schema (first production PR: storage only).
 *
 * Everything lives in ONE dedicated PostgreSQL schema (`authority_coordinator` by default), separate from the Authority event journal. The schema name is
 * validated and substituted at install time; every object is schema-qualified and every trigger function pins `search_path = ''`, so nothing depends on the
 * session's search_path.
 *
 * The TypeScript store (store.ts) does the work with conditional, locked transitions; THIS file makes the database refuse what the store must never do, even
 * to a buggy or hostile caller holding the worker role: illegal state transitions, a version that does not advance by one, a quorum that is not met, a
 * rejection that was not recorded, a completion without a live claim of the right fencing epoch, an outbox row that does not match the run's terminal state
 * (checked at COMMIT: a deferred constraint trigger), rewritten or deleted decisions/outbox payloads, TRUNCATE.
 *
 * Reviewer identities are HOST ASSERTIONS in this version (`identity_assurance` is pinned to 'HOST_ASSERTED' by a CHECK): nothing here authenticates a person.
 */

export const DEFAULT_COORDINATOR_SCHEMA = "authority_coordinator";
export const COORDINATOR_SCHEMA_VERSION = 1;

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,40}$/;

/** A PostgreSQL identifier is only ever substituted after this check (lowercase, no quoting needed). */
export function assertIdentifier(name: string, what: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`invalid ${what} "${name}": lowercase letters, digits and underscores only (max 41 characters)`);
  return name;
}

export function coordinatorSchemaSql(schema: string): string {
  const S = assertIdentifier(schema, "schema name");
  return `
CREATE SCHEMA ${S};
REVOKE ALL ON SCHEMA ${S} FROM PUBLIC;

CREATE TABLE ${S}.schema_info (version integer NOT NULL);
INSERT INTO ${S}.schema_info (version) VALUES (${COORDINATOR_SCHEMA_VERSION});

CREATE TABLE ${S}.runs (
  run_id text PRIMARY KEY CHECK (length(run_id) BETWEEN 1 AND 200),
  state text NOT NULL CHECK (state IN ('PENDING','AWAITING_APPROVAL','APPROVED','REJECTED','DECIDED','ABORTED')),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  required_approvals smallint CHECK (required_approvals IN (1, 2)),
  sensitivity text CHECK (sensitivity IN ('ORDINARY','SENSITIVE')),
  outcome text CHECK (outcome IN ('APPROVED','REJECTED')),
  decided_fencing_epoch bigint CHECK (decided_fencing_epoch >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (state IN ('PENDING','ABORTED') OR (required_approvals IS NOT NULL AND sensitivity IS NOT NULL)),
  CHECK (sensitivity IS DISTINCT FROM 'SENSITIVE' OR required_approvals = 2),
  CHECK ((state = 'DECIDED') = (decided_fencing_epoch IS NOT NULL)),
  CHECK (outcome IS NOT DISTINCT FROM (CASE state WHEN 'DECIDED' THEN 'APPROVED' WHEN 'REJECTED' THEN 'REJECTED' END))
);

CREATE TABLE ${S}.decisions (
  seq bigserial PRIMARY KEY,
  run_id text NOT NULL REFERENCES ${S}.runs (run_id),
  decision_id text NOT NULL CHECK (length(decision_id) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('APPROVE','REJECT','REVOKE')),
  reviewer_id text NOT NULL CHECK (length(reviewer_id) BETWEEN 1 AND 200),
  identity_assurance text NOT NULL CHECK (identity_assurance = 'HOST_ASSERTED'),
  reason text CHECK (length(reason) <= 2000),
  applied boolean NOT NULL,
  disposition text NOT NULL,
  state_before text NOT NULL,
  state_after text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, decision_id),
  CHECK ((disposition = 'APPLIED') = applied)
);
CREATE INDEX decisions_by_run ON ${S}.decisions (run_id, seq);

CREATE TABLE ${S}.claims (
  run_id text PRIMARY KEY REFERENCES ${S}.runs (run_id),
  worker_id text NOT NULL CHECK (length(worker_id) BETWEEN 1 AND 200),
  fencing_epoch bigint NOT NULL CHECK (fencing_epoch >= 1),
  lease_expires_at timestamptz NOT NULL,
  released boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE ${S}.outbox (
  seq bigserial PRIMARY KEY,
  event_id text NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 400),
  run_id text NOT NULL UNIQUE REFERENCES ${S}.runs (run_id),
  kind text NOT NULL CHECK (kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED')),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DISPATCHED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'DISPATCHED') = (dispatched_at IS NOT NULL))
);
CREATE INDEX outbox_pending ON ${S}.outbox (seq) WHERE status = 'PENDING';

-- Number of reviewers whose LATEST applied APPROVE/REVOKE is an APPROVE: a reviewer counts at most once, however many times they approved.
CREATE FUNCTION ${S}.active_approvals(p_run text) RETURNS integer LANGUAGE sql STABLE SET search_path = '' AS $f$
  SELECT count(*)::integer FROM (
    SELECT DISTINCT ON (reviewer_id) kind FROM ${S}.decisions
    WHERE run_id = p_run AND applied AND kind IN ('APPROVE','REVOKE') ORDER BY reviewer_id, seq DESC
  ) latest WHERE kind = 'APPROVE'
$f$;

CREATE FUNCTION ${S}.forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  RAISE EXCEPTION 'coordinator: % on %.% is forbidden', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'P0001';
END
$f$;

CREATE FUNCTION ${S}.runs_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  approvals integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'PENDING' OR NEW.version <> 0 THEN
      RAISE EXCEPTION 'coordinator: a run starts PENDING at version 0' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.run_id <> OLD.run_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'coordinator: run_id and created_at are immutable' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'coordinator: the version of run % must advance by exactly one (% -> %)', OLD.run_id, OLD.version, NEW.version USING ERRCODE = 'P0001';
  END IF;
  IF NOT (NEW.state = ANY (CASE OLD.state
      WHEN 'PENDING' THEN ARRAY['AWAITING_APPROVAL','ABORTED']
      WHEN 'AWAITING_APPROVAL' THEN ARRAY['AWAITING_APPROVAL','APPROVED','REJECTED','ABORTED']
      WHEN 'APPROVED' THEN ARRAY['APPROVED','AWAITING_APPROVAL','REJECTED','DECIDED','ABORTED']
      ELSE ARRAY[]::text[] END)) THEN
    RAISE EXCEPTION 'coordinator: illegal transition % -> % for run %', OLD.state, NEW.state, OLD.run_id USING ERRCODE = 'P0001';
  END IF;
  IF OLD.state = 'PENDING' AND NEW.state = 'AWAITING_APPROVAL' THEN
    NULL; -- the policy is set exactly here, and never changes afterwards
  ELSIF NEW.required_approvals IS DISTINCT FROM OLD.required_approvals OR NEW.sensitivity IS DISTINCT FROM OLD.sensitivity THEN
    RAISE EXCEPTION 'coordinator: the approval policy of run % is immutable once requested', OLD.run_id USING ERRCODE = 'P0001';
  END IF;
  IF NEW.state IN ('AWAITING_APPROVAL','APPROVED','DECIDED') THEN
    approvals := ${S}.active_approvals(NEW.run_id);
    IF (approvals >= NEW.required_approvals) <> (NEW.state IN ('APPROVED','DECIDED')) THEN
      RAISE EXCEPTION 'coordinator: run % in % has % active approval(s) for a quorum of %', NEW.run_id, NEW.state, approvals, NEW.required_approvals USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW.state = 'REJECTED' AND NOT EXISTS (SELECT 1 FROM ${S}.decisions WHERE run_id = NEW.run_id AND kind = 'REJECT' AND applied) THEN
    RAISE EXCEPTION 'coordinator: run % cannot be REJECTED without a recorded, applied refusal', NEW.run_id USING ERRCODE = 'P0001';
  END IF;
  IF NEW.state = 'DECIDED' AND NOT EXISTS (
      SELECT 1 FROM ${S}.claims
      WHERE run_id = NEW.run_id AND fencing_epoch = NEW.decided_fencing_epoch AND NOT released AND lease_expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'coordinator: run % can only be DECIDED under a live claim of fencing epoch %', NEW.run_id, NEW.decided_fencing_epoch USING ERRCODE = 'P0001';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.decisions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  current_state text;
BEGIN
  SELECT state INTO current_state FROM ${S}.runs WHERE run_id = NEW.run_id;
  IF current_state IS DISTINCT FROM NEW.state_before THEN
    RAISE EXCEPTION 'coordinator: decision recorded against state % but the run is %', NEW.state_before, current_state USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.claims_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  run_state text;
BEGIN
  SELECT state INTO run_state FROM ${S}.runs WHERE run_id = NEW.run_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.fencing_epoch <> 1 OR NEW.released OR run_state <> 'APPROVED' THEN
      RAISE EXCEPTION 'coordinator: a first claim has epoch 1 and needs an APPROVED run' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.run_id <> OLD.run_id THEN RAISE EXCEPTION 'coordinator: claim run_id is immutable' USING ERRCODE = 'P0001'; END IF;
  IF NEW.fencing_epoch = OLD.fencing_epoch THEN
    IF NEW.worker_id <> OLD.worker_id THEN RAISE EXCEPTION 'coordinator: a claim keeps its worker within an epoch' USING ERRCODE = 'P0001'; END IF;
    IF OLD.released AND NOT NEW.released THEN RAISE EXCEPTION 'coordinator: a released claim stays released' USING ERRCODE = 'P0001'; END IF;
    IF NEW.lease_expires_at <> OLD.lease_expires_at AND (OLD.released OR OLD.lease_expires_at <= clock_timestamp()) THEN
      RAISE EXCEPTION 'coordinator: a released or expired claim cannot be renewed' USING ERRCODE = 'P0001';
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
    RETURN NEW;
  END IF;
  IF NEW.event_id <> OLD.event_id OR NEW.run_id <> OLD.run_id OR NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'coordinator: an outbox event is immutable (only its delivery status changes)' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'DISPATCHED' AND (NEW.status <> 'DISPATCHED' OR NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at) THEN
    RAISE EXCEPTION 'coordinator: a dispatched outbox event stays dispatched' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.attempts < OLD.attempts THEN RAISE EXCEPTION 'coordinator: attempts never decrease' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END
$f$;

-- Checked at COMMIT: a run is terminal-with-a-decision (DECIDED / REJECTED) if and only if its outbox event exists, in the same transaction.
CREATE FUNCTION ${S}.run_outbox_pairing() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  r record;
  o record;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    SELECT * INTO r FROM ${S}.runs WHERE run_id = NEW.run_id;
    SELECT * INTO o FROM ${S}.outbox WHERE run_id = NEW.run_id;
  ELSE
    SELECT * INTO r FROM ${S}.runs WHERE run_id = NEW.run_id;
    o := NEW;
  END IF;
  IF r.state IN ('DECIDED','REJECTED') THEN
    IF o.run_id IS NULL OR o.kind IS DISTINCT FROM (CASE r.state WHEN 'DECIDED' THEN 'RUN_APPROVED_DECIDED' ELSE 'RUN_REJECTED' END) THEN
      RAISE EXCEPTION 'coordinator: run % is % without its matching outbox event', r.run_id, r.state USING ERRCODE = 'P0001';
    END IF;
  ELSIF o.run_id IS NOT NULL THEN
    RAISE EXCEPTION 'coordinator: outbox event for run % which is %', r.run_id, r.state USING ERRCODE = 'P0001';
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
CREATE TRIGGER outbox_guard BEFORE INSERT OR UPDATE ON ${S}.outbox FOR EACH ROW EXECUTE FUNCTION ${S}.outbox_guard();
CREATE TRIGGER outbox_no_delete BEFORE DELETE ON ${S}.outbox FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER outbox_no_truncate BEFORE TRUNCATE ON ${S}.outbox FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE CONSTRAINT TRIGGER runs_outbox_pairing AFTER INSERT OR UPDATE ON ${S}.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();
CREATE CONSTRAINT TRIGGER outbox_run_pairing AFTER INSERT ON ${S}.outbox DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${S}.run_outbox_pairing();
`;
}

/** Grants for two NOLOGIN-or-LOGIN roles that the operator created: a worker (read/write what the store needs, never delete/truncate/DDL) and a reader. */
export function coordinatorGrantsSql(schema: string, roles: { readonly worker: string; readonly reader?: string }): string {
  const S = assertIdentifier(schema, "schema name");
  const W = assertIdentifier(roles.worker, "worker role");
  const reader = roles.reader === undefined ? "" : `
GRANT USAGE ON SCHEMA ${S} TO ${assertIdentifier(roles.reader, "reader role")};
GRANT SELECT ON ALL TABLES IN SCHEMA ${S} TO ${roles.reader};`;
  return `
GRANT USAGE ON SCHEMA ${S} TO ${W};
GRANT SELECT, INSERT, UPDATE ON ${S}.runs TO ${W};
GRANT SELECT, INSERT ON ${S}.decisions TO ${W};
GRANT SELECT, INSERT, UPDATE ON ${S}.claims TO ${W};
GRANT SELECT, INSERT ON ${S}.outbox TO ${W};
GRANT UPDATE (status, attempts, dispatched_at) ON ${S}.outbox TO ${W};
GRANT SELECT ON ${S}.schema_info TO ${W};
GRANT USAGE ON SEQUENCE ${S}.decisions_seq_seq, ${S}.outbox_seq_seq TO ${W};
GRANT EXECUTE ON FUNCTION ${S}.active_approvals(text) TO ${W};${reader}
`;
}
