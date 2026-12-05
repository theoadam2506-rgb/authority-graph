/**
 * Durable dispatcher — the SQL schema (D1: storage, identifiers, transitions; NO loop, NO Authority call, NO effect, not even a simulated one).
 *
 * SECURITY MODEL. One dedicated schema (`authority_dispatcher` by default) in the SAME database as the coordinator, owned by a DEDICATED NOLOGIN, non-superuser owner role the application never uses. Four application roles
 * (`ingest`, `worker`, `operator`, `reader`), each with its own pool, hold SELECT on the tables (never the claim token hash) and NOTHING else on them: no DML, no TRUNCATE, no sequence, no DDL. Every mutation is a
 * SECURITY DEFINER function owned by the owner, `search_path = ''`, every type `pg_catalog`-qualified (a temporary table named like a type cannot shadow it), EXECUTE revoked from PUBLIC and granted to ONE family.
 * The functions validate identifiers strictly, check claims and fencing, **recompute every derived identifier themselves** (the action id and the idempotency key are never accepted from a caller), and require
 * evidence (a RESULT step of the right kind and outcome, used once) for each transition. Triggers re-check the structure (transition table, immutability, append-only, hash chain) as a SECOND layer.
 *
 * WHAT THE DATABASE CANNOT KNOW (and the doc must keep saying): it cannot check that an action text is in RFC 8785 canonical form (only that its sha-256 equals the approved digest: no substitution is possible, but the
 * canonical form is enforced by the client library, `isCanonicalText`); it cannot check that a step really happened in Authority or at the target (a step is an assertion of the holder of the worker role); an
 * "operator" is a role, not a person. Reviewer identities of the coordinator stay HOST_ASSERTED; nothing here makes anything ready for a real effect.
 */
export const DEFAULT_DISPATCHER_SCHEMA = "authority_dispatcher";
export const DISPATCHER_SCHEMA_VERSION = 1;

export const LIMITS = {
  maxActionBytes: 64 * 1024,
  maxStepDetailBytes: 16 * 1024,
  maxStepsPerDelivery: 2000,
  maxAttempts: 20,
  maxEvidenceBytes: 16 * 1024,
  minLeaseMs: 10,
  maxLeaseMs: 15 * 60 * 1000,
  minJournalWindowMs: 60_000,
  maxJournalWindowMs: 24 * 60 * 60 * 1000,
  defaultJournalWindowMs: 60 * 60 * 1000,
} as const;

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,40}$/;
const NAME_RE = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
const ACTOR_RE = "^[a-z0-9][a-z0-9._@:+-]{0,127}$";
const EVENT_RE = "^coordinator:v1:[A-Za-z0-9][A-Za-z0-9._-]{0,127}:RUN_APPROVED_DECIDED$";
const TOKEN_RE = "^[A-Za-z0-9_-]{43,128}$";
const REASON_RE = "^[A-Z][A-Z0-9_]{2,63}$";
// an instant the database reads the same way in EVERY session: ISO 8601 with an EXPLICIT zone (Z or an offset), never a zone-less string (it would be read in the session's TimeZone)
const INSTANT_RE = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$";
export const NAME_PATTERN = new RegExp(NAME_RE);
export const ACTOR_PATTERN = new RegExp(ACTOR_RE);
export const TOKEN_PATTERN = new RegExp(TOKEN_RE);
export const REASON_PATTERN = new RegExp(REASON_RE);

export function assertIdentifier(name: string, what: string): string {
  if (!IDENTIFIER.test(name) || name === "public" || name.startsWith("pg_")) throw new Error(`invalid ${what}: lowercase letters, digits and underscores only (max 41 characters), not "public" nor "pg_*"`);
  return name;
}

export interface DispatcherInstallOptions {
  readonly schema: string;
  /** The dedicated owner role (NOLOGIN, not superuser): owns every object; the application never connects as it. */
  readonly owner: string;
  /** The enforcement point id this dispatcher redeems tickets as (a ticket for another one is refused by the database). */
  readonly enforcementPointId: string;
  /** W of the design (section 6.1): how long after a ticket's expiry an absence in Authority's journal may be considered. Default 1 hour; between 1 minute and 24 hours. */
  readonly journalWindowMs?: number;
}

/** Delivery states and the transition table (the single source: the SQL is generated from it, a test compares the database to it). */
export const STATES = [
  "NEW", "VERIFIED", "ATTEMPTED", "AWAITING_AUTHORITY", "AUTHORIZED", "REDEEM_UNKNOWN", "REDEEMED", "REDEEMED_BLOCKED", "EFFECT_STARTED", "EFFECT_CONFIRMED", "EFFECT_REFUSED", "EFFECT_UNCERTAIN",
  "REPORTED", "DONE", "BLOCKED", "NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR",
] as const;
export type DeliveryState = (typeof STATES)[number];
export const TERMINAL_STATES: readonly DeliveryState[] = ["DONE", "CLOSED_BY_OPERATOR"];
/** States a worker never picks up on its own: they wait for an operator. */
export const OPERATOR_OWNED_STATES: readonly DeliveryState[] = ["BLOCKED", "NEEDS_RECONCILIATION", ...TERMINAL_STATES];

export const TRANSITIONS: Readonly<Record<DeliveryState, readonly DeliveryState[]>> = {
  NEW: ["VERIFIED", "BLOCKED"],
  VERIFIED: ["ATTEMPTED", "BLOCKED", "NEEDS_RECONCILIATION"],
  ATTEMPTED: ["AUTHORIZED", "AWAITING_AUTHORITY", "BLOCKED", "NEEDS_RECONCILIATION"],
  AWAITING_AUTHORITY: ["AUTHORIZED", "BLOCKED", "NEEDS_RECONCILIATION"],
  // an expired, unredeemed ticket goes back to ATTEMPTED (the coordinator attempt already exists) to ask Authority again for the SAME action id
  AUTHORIZED: ["REDEEMED", "REDEEM_UNKNOWN", "ATTEMPTED", "BLOCKED", "NEEDS_RECONCILIATION"],
  REDEEM_UNKNOWN: ["REDEEMED", "BLOCKED", "NEEDS_RECONCILIATION"],
  REDEEMED: ["EFFECT_STARTED", "REDEEMED_BLOCKED", "NEEDS_RECONCILIATION"],
  REDEEMED_BLOCKED: ["NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR"],
  EFFECT_STARTED: ["EFFECT_CONFIRMED", "EFFECT_REFUSED", "EFFECT_UNCERTAIN"],
  EFFECT_CONFIRMED: ["REPORTED"],
  EFFECT_REFUSED: ["NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR"],
  EFFECT_UNCERTAIN: ["EFFECT_CONFIRMED", "NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR"],
  REPORTED: ["DONE"],
  BLOCKED: ["NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR", "VERIFIED"], // BLOCKED -> VERIFIED only through bump_generation
  NEEDS_RECONCILIATION: ["CLOSED_BY_OPERATOR", "VERIFIED"], // NEEDS_RECONCILIATION -> VERIFIED only through bump_generation
  DONE: [],
  CLOSED_BY_OPERATOR: [],
};

/** (kind, phase) pairs of the journal and the states in which each may be written. INTENT/RESULT kinds bracket an external interaction; OBSERVATION kinds record a read. */
export const STEP_KINDS = {
  GATE: { phases: ["OBSERVATION"], states: ["NEW", "VERIFIED", "ATTEMPTED", "AWAITING_AUTHORITY", "AUTHORIZED", "REDEEM_UNKNOWN", "REDEEMED", "EFFECT_UNCERTAIN"] },
  OUTBOX_ATTEMPT: { phases: ["INTENT", "RESULT"], states: ["VERIFIED"] },
  AUTHORIZE: { phases: ["INTENT", "RESULT"], states: ["ATTEMPTED", "AWAITING_AUTHORITY"] },
  REDEEM: { phases: ["INTENT", "RESULT"], states: ["AUTHORIZED"] },
  JOURNAL_OBSERVATION: { phases: ["OBSERVATION"], states: ["AUTHORIZED", "REDEEM_UNKNOWN"] }, // a worker cannot write in a state that waits for an operator: the observation is written BEFORE moving there
  // the effect and the redemption are attempted AT MOST ONCE per generation (never replayed blindly); what is learned afterwards comes from lookups and observations
  EFFECT: { phases: ["INTENT", "RESULT"], states: ["REDEEMED", "EFFECT_STARTED"] },
  EFFECT_LOOKUP: { phases: ["INTENT", "RESULT"], states: ["EFFECT_STARTED", "EFFECT_UNCERTAIN"] }, // a search for the effect at the target by idempotency key: it may be repeated, and it never repeats the effect
  REPORT: { phases: ["INTENT", "RESULT"], states: ["EFFECT_CONFIRMED"] },
  UNCERTAINTY_REPORT: { phases: ["INTENT", "RESULT"], states: ["REDEEM_UNKNOWN", "EFFECT_UNCERTAIN"] }, // the coordinator's "mark uncertain"
  DISPATCH_MARK: { phases: ["INTENT", "RESULT"], states: ["REPORTED"] }, // the coordinator's "mark dispatched"
} as const;
/** How many attempts (INTENT/RESULT brackets) one kind may have per generation. A redemption and an effect are never attempted twice. */
export const MAX_ATTEMPTS: Readonly<Record<string, number>> = { EFFECT: 1, REDEEM: 1 };
export const DEFAULT_MAX_ATTEMPTS = 20;

export const ROLE_FUNCTIONS = {
  ingest: ["register_action(text, text, text)"],
  worker: [
    "open_delivery(text, text, text, bigint)", "claim_delivery(text, text, integer, text)", "renew_delivery_claim(text, text, bigint, text, integer)", "release_delivery_claim(text, text, bigint, text)",
    "record_step(text, text, bigint, text, text, text, text, jsonb)", "advance(text, text, bigint, text, text, text, jsonb, timestamptz, bigint)",
  ],
  operator: ["close_delivery(text, text, text, jsonb)", "bump_generation(text, text, text, jsonb)"],
} as const;
export type DispatcherRoleFamily = keyof typeof ROLE_FUNCTIONS | "reader";
export interface DispatcherRoles {
  readonly ingest: string;
  readonly worker: string;
  readonly operator: string;
  readonly reader: string;
}

const list = (xs: readonly string[]): string => xs.map((x) => `'${x}'`).join(", ");

export function dispatcherSchemaSql(options: DispatcherInstallOptions): string {
  const S = assertIdentifier(options.schema, "schema name");
  const O = assertIdentifier(options.owner, "owner role");
  if (typeof options.enforcementPointId !== "string" || !NAME_PATTERN.test(options.enforcementPointId)) throw new Error("invalid enforcement point id");
  const W = options.journalWindowMs ?? LIMITS.defaultJournalWindowMs;
  if (!Number.isInteger(W) || W < LIMITS.minJournalWindowMs || W > LIMITS.maxJournalWindowMs) throw new Error("journalWindowMs must be an integer between 1 minute and 24 hours");
  const L = LIMITS;
  const transitionRows = STATES.flatMap((from) => TRANSITIONS[from].map((to) => `('${from}','${to}')`)).join(", ");
  const kindRows = Object.entries(STEP_KINDS).flatMap(([kind, v]) => v.phases.flatMap((phase) => v.states.map((state) => `('${kind}','${phase}','${state}')`))).join(", ");
  return `
CREATE SCHEMA ${S} AUTHORIZATION ${O};
REVOKE ALL ON SCHEMA ${S} FROM PUBLIC;
SET LOCAL ROLE ${O};

CREATE TABLE ${S}.schema_info (version integer NOT NULL);
CREATE TABLE ${S}.config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enforcement_point_id text NOT NULL CHECK (enforcement_point_id ~ '${NAME_RE}'),
  journal_window_ms integer NOT NULL CHECK (journal_window_ms BETWEEN ${L.minJournalWindowMs} AND ${L.maxJournalWindowMs})
);
INSERT INTO ${S}.config (enforcement_point_id, journal_window_ms) VALUES ('${options.enforcementPointId}', ${W});

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- internal helpers (never granted to an application role)
CREATE FUNCTION ${S}.fail(p_code text, p_message text) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  RAISE EXCEPTION '%', p_message USING ERRCODE = 'CR001', DETAIL = p_code;
END
$f$;

CREATE FUNCTION ${S}.require_read_committed() RETURNS void LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN PERFORM ${S}.fail('ISOLATION_LEVEL', 'the dispatcher functions require a READ COMMITTED transaction'); END IF;
END
$f$;

CREATE FUNCTION ${S}.require_match(p_value text, p_pattern text, p_what text) RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $f$
BEGIN
  IF p_value IS NULL OR p_value !~ p_pattern THEN PERFORM ${S}.fail('INVALID_INPUT', p_what || ' is not valid'); END IF;
END
$f$;

CREATE FUNCTION ${S}.token_hash(p_token text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex')
$f$;

CREATE FUNCTION ${S}.text_digest(p_text text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_text, 'UTF8')), 'hex')
$f$;

-- The identifiers of the contract (ids.ts): domain-separated, NUL-separated fields (none can contain a NUL), recomputed here and never accepted from a caller.
CREATE FUNCTION ${S}.derive_action_id(p_run text, p_digest text, p_generation integer) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT 'disp1-' || pg_catalog.encode(pg_catalog.sha256(
    pg_catalog.convert_to('authority-dispatcher:v1:action', 'UTF8') || '\\x00'::pg_catalog.bytea || pg_catalog.convert_to(p_run, 'UTF8') || '\\x00'::pg_catalog.bytea
    || pg_catalog.convert_to(p_digest, 'UTF8') || '\\x00'::pg_catalog.bytea || pg_catalog.convert_to(p_generation::pg_catalog.text, 'UTF8')), 'hex')
$f$;

CREATE FUNCTION ${S}.derive_idempotency_key(p_event text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT 'disp1-idem-' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('authority-dispatcher:v1:idem', 'UTF8') || '\\x00'::pg_catalog.bytea || pg_catalog.convert_to(p_event, 'UTF8')), 'hex')
$f$;

CREATE FUNCTION ${S}.event_id_of(p_run text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT 'coordinator:v1:' || p_run || ':RUN_APPROVED_DECIDED'
$f$;

CREATE FUNCTION ${S}.transition_allowed(p_from text, p_to text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT EXISTS (SELECT 1 FROM (VALUES ${transitionRows}) t(f, x) WHERE t.f = p_from AND t.x = p_to)
$f$;

CREATE FUNCTION ${S}.step_allowed(p_kind text, p_phase text, p_state text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT EXISTS (SELECT 1 FROM (VALUES ${kindRows}) t(k, p, s) WHERE t.k = p_kind AND t.p = p_phase AND t.s = p_state)
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- tables
CREATE TABLE ${S}.actions (
  run_id text NOT NULL CHECK (run_id ~ '${NAME_RE}'),
  action_digest text NOT NULL CHECK (action_digest ~ '^[0-9a-f]{64}$'),
  action_text text NOT NULL CHECK (octet_length(action_text) BETWEEN 2 AND ${L.maxActionBytes}),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, action_digest),
  CHECK (${S}.text_digest(action_text) = action_digest)
);

CREATE TABLE ${S}.deliveries (
  event_id text PRIMARY KEY CHECK (event_id ~ '${EVENT_RE}'),
  run_id text NOT NULL,
  action_digest text NOT NULL,
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  action_id text NOT NULL UNIQUE,
  idempotency_key text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'NEW' CHECK (state IN (${list(STATES)})),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  coordinator_epoch bigint NOT NULL CHECK (coordinator_epoch >= 1),
  claim_worker_id text CHECK (claim_worker_id ~ '${NAME_RE}'),
  claim_token_hash text CHECK (claim_token_hash ~ '^[0-9a-f]{64}$'),
  claim_epoch bigint NOT NULL DEFAULT 0 CHECK (claim_epoch >= 0),
  lease_expires_at timestamptz,
  claim_released boolean NOT NULL DEFAULT true,
  ticket jsonb,
  ticket_expires_at timestamptz,
  decision_sequence bigint,
  block_reason text CHECK (block_reason ~ '${REASON_RE}'),
  last_evidence_seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (run_id, action_digest) REFERENCES ${S}.actions (run_id, action_digest),
  CHECK (event_id = ${S}.event_id_of(run_id)),
  CHECK (action_id = ${S}.derive_action_id(run_id, action_digest, generation)),
  CHECK (idempotency_key = ${S}.derive_idempotency_key(event_id)),
  CHECK ((state = 'BLOCKED') = (block_reason IS NOT NULL)),
  CHECK ((claim_epoch = 0) = (claim_worker_id IS NULL AND claim_token_hash IS NULL AND lease_expires_at IS NULL)),
  CHECK (state NOT IN ('AUTHORIZED', 'REDEEM_UNKNOWN', 'REDEEMED', 'REDEEMED_BLOCKED', 'EFFECT_STARTED', 'EFFECT_CONFIRMED', 'EFFECT_REFUSED', 'EFFECT_UNCERTAIN', 'REPORTED', 'DONE') OR ticket IS NOT NULL),
  CHECK (ticket IS NULL OR (ticket_expires_at IS NOT NULL AND decision_sequence IS NOT NULL))
);
CREATE INDEX deliveries_claimable ON ${S}.deliveries (created_at) WHERE state NOT IN ('BLOCKED', 'NEEDS_RECONCILIATION', 'DONE', 'CLOSED_BY_OPERATOR');

CREATE TABLE ${S}.steps (
  event_id text NOT NULL REFERENCES ${S}.deliveries (event_id),
  seq integer NOT NULL CHECK (seq >= 1),
  generation integer NOT NULL CHECK (generation >= 1),
  kind text NOT NULL CHECK (kind IN (${list(Object.keys(STEP_KINDS))})),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  phase text NOT NULL CHECK (phase IN ('INTENT', 'RESULT', 'OBSERVATION')),
  outcome text NOT NULL CHECK (outcome IN ('PENDING', 'DEFINITE_OK', 'DEFINITE_REFUSED', 'UNKNOWN', 'OBSERVED')),
  detail jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object' AND octet_length(detail::text) <= ${L.maxStepDetailBytes}),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_id, seq),
  CHECK ((phase = 'INTENT') = (outcome = 'PENDING')),
  CHECK ((phase = 'OBSERVATION') = (outcome = 'OBSERVED')),
  CHECK ((phase = 'OBSERVATION') = (attempt = 0)),
  CHECK (phase <> 'RESULT' OR outcome IN ('DEFINITE_OK', 'DEFINITE_REFUSED', 'UNKNOWN'))
);
-- one INTENT and at most one RESULT per ATTEMPT of a kind in a generation (an observation may repeat); attempts are numbered 1, 2, ... per (delivery, generation, kind), append-only
CREATE UNIQUE INDEX steps_one_per_interaction ON ${S}.steps (event_id, generation, kind, attempt, phase) WHERE phase IN ('INTENT', 'RESULT');

CREATE TABLE ${S}.generations (
  event_id text NOT NULL REFERENCES ${S}.deliveries (event_id),
  generation integer NOT NULL CHECK (generation >= 2),
  previous_action_id text NOT NULL,
  new_action_id text NOT NULL,
  decided_by text NOT NULL CHECK (decided_by ~ '${ACTOR_RE}'),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 2000),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= ${L.maxEvidenceBytes}),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_id, generation)
);

CREATE TABLE ${S}.reconciliation_log (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL REFERENCES ${S}.deliveries (event_id),
  action text NOT NULL CHECK (action IN ('OPEN', 'CLOSE')),
  reason text NOT NULL CHECK (reason ~ '${REASON_RE}'),
  actor text NOT NULL CHECK (actor ~ '${ACTOR_RE}' OR actor ~ '${NAME_RE}'),
  note text CHECK (char_length(note) <= 2000),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= ${L.maxEvidenceBytes}),
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION ${S}.max_attempts(p_kind text) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT CASE p_kind WHEN 'EFFECT' THEN 1 WHEN 'REDEEM' THEN 1 ELSE ${L.maxAttempts} END
$f$;

-- What forbids a new generation for a delivery, or NULL when nothing does. ONE definition, used by bump_generation AND by the guard trigger (so raw SQL as the owner cannot bypass it).
-- A new generation means a NEW ticket and a new action id: it is refused while the journal of the current generation shows a redemption, an effect, or an absence that is not ESTABLISHED:
--  * REDEMPTION_OR_EFFECT_ON_RECORD: a successful redemption, an observation that presents the redemption, or ANY step of an effect or of a search for it;
--  * NON_REDEMPTION_NOT_ESTABLISHED: no observation ABSENT_ESTABLISHED that (a) comes AFTER the intent of the redemption (if one was attempted), (b) says it is complete and continuous, (c) carries the time it was read
--    (readAt), not in the future of the step and not before the redemption intent, and (d) was read at least W (config.journal_window_ms) after the expiry of the ticket this generation held.
CREATE FUNCTION ${S}.generation_blockers(p_event text) RETURNS text LANGUAGE plpgsql STABLE SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
  v_redeem_intent pg_catalog.record;
  v_ok pg_catalog.bool;
  w pg_catalog.int4;
BEGIN
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event;
  IF EXISTS (SELECT 1 FROM ${S}.steps s WHERE s.event_id = p_event AND s.generation = d.generation AND (
       (s.kind = 'REDEEM' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK') OR (s.kind = 'JOURNAL_OBSERVATION' AND s.detail->>'verdict' = 'REDEEMED_PRESENT') OR s.kind IN ('EFFECT', 'EFFECT_LOOKUP'))) THEN
    RETURN 'REDEMPTION_OR_EFFECT_ON_RECORD';
  END IF;
  SELECT s.seq, s.at INTO v_redeem_intent FROM ${S}.steps s WHERE s.event_id = p_event AND s.generation = d.generation AND s.kind = 'REDEEM' AND s.phase = 'INTENT' ORDER BY s.seq DESC LIMIT 1;
  SELECT c.journal_window_ms INTO w FROM ${S}.config c;
  SELECT EXISTS (
    SELECT 1 FROM ${S}.steps o WHERE o.event_id = p_event AND o.generation = d.generation AND o.kind = 'JOURNAL_OBSERVATION' AND o.detail->>'verdict' = 'ABSENT_ESTABLISHED'
      AND o.seq > coalesce(v_redeem_intent.seq, 0)
      AND o.detail->>'complete' = 'true' AND o.detail->>'continuous' = 'true'
      AND (o.detail->>'readAt') ~ '${INSTANT_RE}'
      AND pg_catalog.pg_input_is_valid(o.detail->>'readAt', 'pg_catalog.timestamptz')
      AND (o.detail->>'readAt')::pg_catalog.timestamptz <= o.at
      AND ((v_redeem_intent.at IS NULL) OR (o.detail->>'readAt')::pg_catalog.timestamptz >= v_redeem_intent.at)
      AND ((d.ticket_expires_at IS NULL) OR (o.detail->>'readAt')::pg_catalog.timestamptz >= d.ticket_expires_at + pg_catalog.make_interval(secs => w / 1000.0))
  ) INTO v_ok;
  IF NOT v_ok THEN RETURN 'NON_REDEMPTION_NOT_ESTABLISHED'; END IF;
  RETURN NULL;
END
$f$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- structural guards (second layer)
CREATE FUNCTION ${S}.forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  RAISE EXCEPTION 'dispatcher: % on %.% is forbidden', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'P0001';
END
$f$;

CREATE FUNCTION ${S}.actions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  IF NOT pg_catalog.pg_input_is_valid(NEW.action_text, 'pg_catalog.jsonb') THEN RAISE EXCEPTION 'dispatcher: an action text must be valid JSON' USING ERRCODE = 'P0001'; END IF;
  IF pg_catalog.jsonb_typeof(NEW.action_text::pg_catalog.jsonb) <> 'object' THEN RAISE EXCEPTION 'dispatcher: an action text must be a JSON object' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.deliveries_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  live pg_catalog.bool;
  operator_move pg_catalog.bool;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'NEW' OR NEW.version <> 0 OR NEW.generation <> 1 OR NEW.claim_epoch <> 0 OR NEW.ticket IS NOT NULL OR NEW.last_evidence_seq <> 0 THEN
      RAISE EXCEPTION 'dispatcher: a delivery starts NEW, generation 1, unclaimed, without ticket' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state IN ('DONE', 'CLOSED_BY_OPERATOR') THEN RAISE EXCEPTION 'dispatcher: a % delivery is final', OLD.state USING ERRCODE = 'P0001'; END IF;
  IF NEW.event_id <> OLD.event_id OR NEW.run_id <> OLD.run_id OR NEW.action_digest <> OLD.action_digest OR NEW.coordinator_epoch <> OLD.coordinator_epoch OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'dispatcher: the identity of a delivery is immutable' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'dispatcher: the version advances by exactly one' USING ERRCODE = 'P0001'; END IF;
  live := OLD.claim_epoch > 0 AND NOT OLD.claim_released AND OLD.lease_expires_at > clock_timestamp();
  -- claims: same discipline as the coordinator's
  IF NEW.claim_epoch = OLD.claim_epoch THEN
    IF NEW.claim_worker_id IS DISTINCT FROM OLD.claim_worker_id OR NEW.claim_token_hash IS DISTINCT FROM OLD.claim_token_hash THEN RAISE EXCEPTION 'dispatcher: a claim keeps its holder within an epoch' USING ERRCODE = 'P0001'; END IF;
    IF OLD.claim_released AND NOT NEW.claim_released THEN RAISE EXCEPTION 'dispatcher: a released claim stays released' USING ERRCODE = 'P0001'; END IF;
    IF NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at AND (OLD.claim_released OR OLD.lease_expires_at <= clock_timestamp()) THEN RAISE EXCEPTION 'dispatcher: a released or expired claim cannot be renewed' USING ERRCODE = 'P0001'; END IF;
    IF NEW.lease_expires_at < OLD.lease_expires_at AND NOT NEW.claim_released THEN RAISE EXCEPTION 'dispatcher: a renewal never shortens a lease' USING ERRCODE = 'P0001'; END IF;
    IF NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at AND OLD.state IN ('BLOCKED', 'NEEDS_RECONCILIATION') THEN RAISE EXCEPTION 'dispatcher: a delivery that waits for an operator is not kept by a lease renewal' USING ERRCODE = 'P0001'; END IF;
  ELSIF NEW.claim_epoch = OLD.claim_epoch + 1 THEN
    IF live THEN RAISE EXCEPTION 'dispatcher: a live claim cannot be taken over' USING ERRCODE = 'P0001'; END IF;
    IF NEW.claim_released THEN RAISE EXCEPTION 'dispatcher: a new epoch starts unreleased' USING ERRCODE = 'P0001'; END IF;
    IF NEW.state IN ('BLOCKED', 'NEEDS_RECONCILIATION') AND NEW.state = OLD.state THEN RAISE EXCEPTION 'dispatcher: a delivery waiting for an operator is not claimed by a worker' USING ERRCODE = 'P0001'; END IF;
  ELSE
    RAISE EXCEPTION 'dispatcher: the claim epoch advances by exactly one (% -> %)', OLD.claim_epoch, NEW.claim_epoch USING ERRCODE = 'P0001';
  END IF;
  IF NEW.generation <> OLD.generation THEN
    -- a new generation exists only through bump_generation: operator decision on record, BLOCKED or NEEDS_RECONCILIATION before, VERIFIED after, no ticket carried over
    IF NEW.generation <> OLD.generation + 1 OR OLD.state NOT IN ('BLOCKED', 'NEEDS_RECONCILIATION') OR NEW.state <> 'VERIFIED' OR NEW.ticket IS NOT NULL OR live THEN
      RAISE EXCEPTION 'dispatcher: a generation changes only by an operator bump, from BLOCKED or NEEDS_RECONCILIATION, to VERIFIED, without ticket and without a live claim' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ${S}.generations g WHERE g.event_id = NEW.event_id AND g.generation = NEW.generation AND g.previous_action_id = OLD.action_id AND g.new_action_id = NEW.action_id) THEN
      RAISE EXCEPTION 'dispatcher: no recorded operator decision for this generation' USING ERRCODE = 'P0001';
    END IF;
    IF ${S}.generation_blockers(OLD.event_id) IS NOT NULL THEN RAISE EXCEPTION 'dispatcher: a new generation is refused: %', ${S}.generation_blockers(OLD.event_id) USING ERRCODE = 'P0001'; END IF;
  END IF; -- (the action id of a generation is fixed by the table's CHECK: it cannot change without the generation)
  IF NEW.state <> OLD.state THEN
    IF NOT ${S}.transition_allowed(OLD.state, NEW.state) THEN RAISE EXCEPTION 'dispatcher: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'P0001'; END IF;
    IF NEW.state = 'REDEEMED_BLOCKED' AND EXISTS (SELECT 1 FROM ${S}.steps s WHERE s.event_id = OLD.event_id AND s.generation = OLD.generation AND s.kind IN ('EFFECT', 'EFFECT_LOOKUP')) THEN
      RAISE EXCEPTION 'dispatcher: REDEEMED_BLOCKED means that no effect was started: an effect step is on record' USING ERRCODE = 'P0001';
    END IF;
    IF OLD.state = 'AUTHORIZED' AND NEW.state = 'ATTEMPTED' AND OLD.ticket_expires_at > clock_timestamp() THEN
      RAISE EXCEPTION 'dispatcher: a ticket that has not expired is not given up' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.state = 'AUTHORIZED' AND NEW.generation = OLD.generation AND OLD.ticket_expires_at IS NOT NULL AND NEW.ticket_expires_at < OLD.ticket_expires_at THEN
      RAISE EXCEPTION 'dispatcher: the expiry bound of a generation only grows' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.state = 'VERIFIED' AND OLD.state IN ('BLOCKED', 'NEEDS_RECONCILIATION') AND NEW.generation = OLD.generation THEN
      RAISE EXCEPTION 'dispatcher: leaving BLOCKED or NEEDS_RECONCILIATION for VERIFIED needs a new generation (an operator decision)' USING ERRCODE = 'P0001';
    END IF;
    operator_move := NEW.state = 'CLOSED_BY_OPERATOR' OR NEW.generation <> OLD.generation;
    IF operator_move THEN
      IF live THEN RAISE EXCEPTION 'dispatcher: an operator decision needs a delivery without a live claim' USING ERRCODE = 'P0001'; END IF;
    ELSIF NOT live THEN
      RAISE EXCEPTION 'dispatcher: a state change needs a live claim of the holder' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.ticket IS DISTINCT FROM OLD.ticket OR NEW.ticket_expires_at IS DISTINCT FROM OLD.ticket_expires_at OR NEW.decision_sequence IS DISTINCT FROM OLD.decision_sequence THEN
    RAISE EXCEPTION 'dispatcher: the ticket changes only with a state change' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.last_evidence_seq < OLD.last_evidence_seq THEN RAISE EXCEPTION 'dispatcher: consumed evidence never goes back' USING ERRCODE = 'P0001'; END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$f$;

CREATE FUNCTION ${S}.steps_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
  prev pg_catalog.record;
  has_intent pg_catalog.bool;
  last_attempt pg_catalog.int4;
BEGIN
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = NEW.event_id;
  IF NEW.generation <> d.generation THEN RAISE EXCEPTION 'dispatcher: a step belongs to the current generation' USING ERRCODE = 'P0001'; END IF;
  SELECT s.seq, s.hash INTO prev FROM ${S}.steps s WHERE s.event_id = NEW.event_id ORDER BY s.seq DESC LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.seq <> 1 OR NEW.prev_hash <> pg_catalog.repeat('0', 64) THEN RAISE EXCEPTION 'dispatcher: the first step is 1 and chains to the zero hash' USING ERRCODE = 'P0001'; END IF;
  ELSIF NEW.seq <> prev.seq + 1 OR NEW.prev_hash <> prev.hash THEN
    RAISE EXCEPTION 'dispatcher: steps form a gapless hash chain' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.seq > ${L.maxStepsPerDelivery} THEN RAISE EXCEPTION 'dispatcher: too many steps for one delivery' USING ERRCODE = 'P0001'; END IF;
  IF NEW.phase = 'RESULT' THEN
    SELECT EXISTS (SELECT 1 FROM ${S}.steps s WHERE s.event_id = NEW.event_id AND s.generation = NEW.generation AND s.kind = NEW.kind AND s.attempt = NEW.attempt AND s.phase = 'INTENT') INTO has_intent;
    IF NOT has_intent THEN RAISE EXCEPTION 'dispatcher: a RESULT needs the INTENT it answers' USING ERRCODE = 'P0001'; END IF;
  ELSIF NEW.phase = 'INTENT' THEN
    SELECT coalesce(max(s.attempt), 0) INTO last_attempt FROM ${S}.steps s WHERE s.event_id = NEW.event_id AND s.generation = NEW.generation AND s.kind = NEW.kind AND s.phase = 'INTENT';
    IF NEW.attempt <> last_attempt + 1 THEN RAISE EXCEPTION 'dispatcher: attempts of a kind are numbered 1, 2, 3, ... without gap or repetition' USING ERRCODE = 'P0001'; END IF;
    IF NEW.attempt > ${S}.max_attempts(NEW.kind) THEN RAISE EXCEPTION 'dispatcher: no further attempt of % is allowed in this generation', NEW.kind USING ERRCODE = 'P0001'; END IF;
    IF last_attempt > 0 AND NOT EXISTS (SELECT 1 FROM ${S}.steps s WHERE s.event_id = NEW.event_id AND s.generation = NEW.generation AND s.kind = NEW.kind AND s.attempt = last_attempt AND s.phase = 'RESULT') THEN
      RAISE EXCEPTION 'dispatcher: the previous attempt of % has no RESULT yet' , NEW.kind USING ERRCODE = 'P0001';
    END IF;
  END IF;
  NEW.hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(NEW.prev_hash || '|' || NEW.event_id || '|' || NEW.seq::pg_catalog.text || '|' || NEW.generation::pg_catalog.text || '|' || NEW.kind || '|' || NEW.attempt::pg_catalog.text || '|' || NEW.phase || '|' || NEW.outcome || '|' || NEW.detail::pg_catalog.text, 'UTF8')), 'hex');
  NEW.at := clock_timestamp();
  RETURN NEW;
END
$f$;

CREATE TRIGGER actions_guard BEFORE INSERT ON ${S}.actions FOR EACH ROW EXECUTE FUNCTION ${S}.actions_guard();
CREATE TRIGGER actions_append_only BEFORE UPDATE OR DELETE ON ${S}.actions FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER actions_no_truncate BEFORE TRUNCATE ON ${S}.actions FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER deliveries_guard BEFORE INSERT OR UPDATE ON ${S}.deliveries FOR EACH ROW EXECUTE FUNCTION ${S}.deliveries_guard();
CREATE TRIGGER deliveries_no_delete BEFORE DELETE ON ${S}.deliveries FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER deliveries_no_truncate BEFORE TRUNCATE ON ${S}.deliveries FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER steps_guard BEFORE INSERT ON ${S}.steps FOR EACH ROW EXECUTE FUNCTION ${S}.steps_guard();
CREATE TRIGGER steps_append_only BEFORE UPDATE OR DELETE ON ${S}.steps FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER steps_no_truncate BEFORE TRUNCATE ON ${S}.steps FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER generations_append_only BEFORE UPDATE OR DELETE ON ${S}.generations FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER generations_no_truncate BEFORE TRUNCATE ON ${S}.generations FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER reconciliation_log_append_only BEFORE UPDATE OR DELETE ON ${S}.reconciliation_log FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER reconciliation_log_no_truncate BEFORE TRUNCATE ON ${S}.reconciliation_log FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER config_frozen BEFORE UPDATE OR DELETE ON ${S}.config FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER config_no_truncate BEFORE TRUNCATE ON ${S}.config FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER schema_info_frozen BEFORE UPDATE OR DELETE ON ${S}.schema_info FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_mutation();
CREATE TRIGGER schema_info_no_truncate BEFORE TRUNCATE ON ${S}.schema_info FOR EACH STATEMENT EXECUTE FUNCTION ${S}.forbid_mutation();

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------
-- THE API: SECURITY DEFINER functions. Each locks the delivery row, validates, applies, and returns what it did.

CREATE FUNCTION ${S}.register_action(p_run text, p_digest text, p_text text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  v_exists pg_catalog.bool;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_match(p_run, '${NAME_RE}', 'run id');
  PERFORM ${S}.require_match(p_digest, '^[0-9a-f]{64}$', 'action digest');
  IF p_text IS NULL OR octet_length(p_text) NOT BETWEEN 2 AND ${L.maxActionBytes} THEN PERFORM ${S}.fail('INVALID_INPUT', 'action text is missing or too large'); END IF;
  -- THE check that prevents substitution: the text must hash to exactly the digest the coordinator approved. The submitter is not trusted; collision resistance is.
  IF ${S}.text_digest(p_text) <> p_digest THEN PERFORM ${S}.fail('DIGEST_MISMATCH', 'the text does not hash to the approved digest'); END IF;
  IF NOT pg_catalog.pg_input_is_valid(p_text, 'pg_catalog.jsonb') THEN PERFORM ${S}.fail('INVALID_INPUT', 'the action text is not valid JSON'); END IF;
  SELECT EXISTS (SELECT 1 FROM ${S}.actions a WHERE a.run_id = p_run AND a.action_digest = p_digest) INTO v_exists;
  IF v_exists THEN RETURN true; END IF;
  INSERT INTO ${S}.actions (run_id, action_digest, action_text) VALUES (p_run, p_digest, p_text) ON CONFLICT (run_id, action_digest) DO NOTHING;
  RETURN false;
END
$f$;

CREATE FUNCTION ${S}.open_delivery(p_event text, p_run text, p_digest text, p_coordinator_epoch bigint)
RETURNS TABLE (out_state text, out_generation integer, out_action_id text, out_idempotency_key text, out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_match(p_event, '${EVENT_RE}', 'event id');
  PERFORM ${S}.require_match(p_run, '${NAME_RE}', 'run id');
  PERFORM ${S}.require_match(p_digest, '^[0-9a-f]{64}$', 'action digest');
  IF p_coordinator_epoch IS NULL OR p_coordinator_epoch < 1 THEN PERFORM ${S}.fail('INVALID_INPUT', 'coordinator epoch must be positive'); END IF;
  IF p_event <> ${S}.event_id_of(p_run) THEN PERFORM ${S}.fail('EVENT_RUN_MISMATCH', 'the event id is not the decision event of this run'); END IF;
  IF NOT EXISTS (SELECT 1 FROM ${S}.actions a WHERE a.run_id = p_run AND a.action_digest = p_digest) THEN PERFORM ${S}.fail('ACTION_NOT_REGISTERED', 'no action text is registered for this run and digest'); END IF;
  INSERT INTO ${S}.deliveries (event_id, run_id, action_digest, coordinator_epoch, action_id, idempotency_key)
  VALUES (p_event, p_run, p_digest, p_coordinator_epoch, ${S}.derive_action_id(p_run, p_digest, 1), ${S}.derive_idempotency_key(p_event))
  ON CONFLICT (event_id) DO NOTHING RETURNING * INTO d;
  IF FOUND THEN RETURN QUERY SELECT d.state, d.generation, d.action_id, d.idempotency_key, false; RETURN; END IF;
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event;
  IF d.run_id <> p_run OR d.action_digest <> p_digest OR d.coordinator_epoch <> p_coordinator_epoch THEN PERFORM ${S}.fail('DELIVERY_MISMATCH', 'a delivery exists for this event with other facts'); END IF;
  RETURN QUERY SELECT d.state, d.generation, d.action_id, d.idempotency_key, true;
END
$f$;

CREATE FUNCTION ${S}.claim_delivery(p_worker text, p_token text, p_lease_ms integer, p_event text)
RETURNS TABLE (out_event text, out_epoch bigint, out_lease timestamptz, out_state text, out_replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
  v_hash pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_match(p_worker, '${NAME_RE}', 'worker id');
  PERFORM ${S}.require_match(p_token, '${TOKEN_RE}', 'claim token');
  v_hash := ${S}.token_hash(p_token);
  IF p_lease_ms IS NULL OR p_lease_ms < ${L.minLeaseMs} OR p_lease_ms > ${L.maxLeaseMs} THEN PERFORM ${S}.fail('INVALID_INPUT', 'lease duration out of bounds'); END IF;
  IF p_event IS NOT NULL THEN
    PERFORM ${S}.require_match(p_event, '${EVENT_RE}', 'event id');
    SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event FOR UPDATE;
    IF NOT FOUND THEN PERFORM ${S}.fail('DELIVERY_NOT_FOUND', 'no such delivery'); END IF;
  ELSE
    SELECT * INTO d FROM ${S}.deliveries x
    WHERE x.state NOT IN ('BLOCKED', 'NEEDS_RECONCILIATION', 'DONE', 'CLOSED_BY_OPERATOR') AND (x.claim_epoch = 0 OR x.claim_released OR x.lease_expires_at <= pg_catalog.clock_timestamp())
    ORDER BY x.created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  IF d.state IN ('BLOCKED', 'NEEDS_RECONCILIATION', 'DONE', 'CLOSED_BY_OPERATOR') THEN PERFORM ${S}.fail('NOT_CLAIMABLE', 'this delivery waits for an operator or is final'); END IF;
  IF d.claim_epoch > 0 AND NOT d.claim_released AND d.lease_expires_at > pg_catalog.clock_timestamp() THEN
    IF d.claim_worker_id = p_worker AND d.claim_token_hash = v_hash THEN RETURN QUERY SELECT d.event_id, d.claim_epoch, d.lease_expires_at, d.state, true; RETURN; END IF;
    PERFORM ${S}.fail('CLAIM_HELD', 'the delivery is claimed by another holder');
  END IF;
  UPDATE ${S}.deliveries SET claim_worker_id = p_worker, claim_token_hash = v_hash, claim_epoch = claim_epoch + 1, claim_released = false, version = version + 1,
    lease_expires_at = pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_ms / 1000.0) WHERE event_id = d.event_id RETURNING * INTO d;
  RETURN QUERY SELECT d.event_id, d.claim_epoch, d.lease_expires_at, d.state, false;
END
$f$;

-- checks the holder (worker id, epoch, secret token, live lease) and returns the LOCKED delivery
CREATE FUNCTION ${S}.locked_claim(p_event text, p_worker text, p_epoch bigint, p_token text) RETURNS ${S}.deliveries LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
BEGIN
  PERFORM ${S}.require_match(p_event, '${EVENT_RE}', 'event id');
  PERFORM ${S}.require_match(p_worker, '${NAME_RE}', 'worker id');
  PERFORM ${S}.require_match(p_token, '${TOKEN_RE}', 'claim token');
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('DELIVERY_NOT_FOUND', 'no such delivery'); END IF;
  IF d.claim_epoch = 0 OR d.claim_epoch <> p_epoch OR d.claim_worker_id <> p_worker OR d.claim_token_hash <> ${S}.token_hash(p_token) THEN PERFORM ${S}.fail('STALE_FENCING', 'not the current claim of this delivery'); END IF;
  IF d.claim_released OR d.lease_expires_at <= pg_catalog.clock_timestamp() THEN PERFORM ${S}.fail('CLAIM_EXPIRED', 'the claim expired or was released'); END IF;
  RETURN d;
END
$f$;

CREATE FUNCTION ${S}.renew_delivery_claim(p_event text, p_worker text, p_epoch bigint, p_token text, p_lease_ms integer)
RETURNS TABLE (out_lease timestamptz) LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  IF p_lease_ms IS NULL OR p_lease_ms < ${L.minLeaseMs} OR p_lease_ms > ${L.maxLeaseMs} THEN PERFORM ${S}.fail('INVALID_INPUT', 'lease duration out of bounds'); END IF;
  d := ${S}.locked_claim(p_event, p_worker, p_epoch, p_token);
  IF d.state IN ('BLOCKED', 'NEEDS_RECONCILIATION', 'DONE', 'CLOSED_BY_OPERATOR') THEN PERFORM ${S}.fail('NOT_RENEWABLE', 'a delivery that waits for an operator, or is final, is not kept by a lease renewal'); END IF;
  UPDATE ${S}.deliveries SET lease_expires_at = greatest(lease_expires_at, pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_ms / 1000.0)), version = version + 1
  WHERE event_id = p_event RETURNING * INTO d;
  RETURN QUERY SELECT d.lease_expires_at;
END
$f$;

CREATE FUNCTION ${S}.release_delivery_claim(p_event text, p_worker text, p_epoch bigint, p_token text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_match(p_event, '${EVENT_RE}', 'event id');
  PERFORM ${S}.require_match(p_worker, '${NAME_RE}', 'worker id');
  PERFORM ${S}.require_match(p_token, '${TOKEN_RE}', 'claim token');
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('DELIVERY_NOT_FOUND', 'no such delivery'); END IF;
  IF d.claim_epoch = 0 OR d.claim_epoch <> p_epoch OR d.claim_worker_id <> p_worker OR d.claim_token_hash <> ${S}.token_hash(p_token) THEN PERFORM ${S}.fail('STALE_FENCING', 'not the current claim of this delivery'); END IF;
  IF d.claim_released THEN RETURN true; END IF;
  UPDATE ${S}.deliveries SET claim_released = true, version = version + 1 WHERE event_id = p_event;
  RETURN false;
END
$f$;

CREATE FUNCTION ${S}.record_step(p_event text, p_worker text, p_epoch bigint, p_token text, p_kind text, p_phase text, p_outcome text, p_detail jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
  v_seq pg_catalog.int4;
  v_prev pg_catalog.text;
  v_found pg_catalog.record;
  v_attempt pg_catalog.int4;
BEGIN
  PERFORM ${S}.require_read_committed();
  IF p_kind IS NULL OR p_phase IS NULL OR p_outcome IS NULL OR p_detail IS NULL THEN PERFORM ${S}.fail('INVALID_INPUT', 'a step needs a kind, a phase, an outcome and a detail'); END IF;
  IF pg_catalog.jsonb_typeof(p_detail) <> 'object' OR octet_length(p_detail::pg_catalog.text) > ${L.maxStepDetailBytes} THEN PERFORM ${S}.fail('INVALID_INPUT', 'the step detail must be a JSON object of bounded size'); END IF;
  IF p_detail->'readAt' IS NOT NULL AND (pg_catalog.jsonb_typeof(p_detail->'readAt') <> 'string' OR (p_detail->>'readAt') !~ '${INSTANT_RE}') THEN PERFORM ${S}.fail('INVALID_INPUT', 'readAt is an ISO 8601 instant with an explicit zone'); END IF;
  d := ${S}.locked_claim(p_event, p_worker, p_epoch, p_token);
  IF NOT ${S}.step_allowed(p_kind, p_phase, d.state) THEN PERFORM ${S}.fail('STEP_NOT_ALLOWED', 'this step is not allowed in state ' || d.state); END IF;
  IF (p_phase = 'INTENT') <> (p_outcome = 'PENDING') OR (p_phase = 'OBSERVATION') <> (p_outcome = 'OBSERVED') OR (p_phase = 'RESULT' AND p_outcome NOT IN ('DEFINITE_OK', 'DEFINITE_REFUSED', 'UNKNOWN')) THEN
    PERFORM ${S}.fail('INVALID_INPUT', 'inconsistent phase and outcome');
  END IF;
  SELECT s.seq, s.hash INTO v_seq, v_prev FROM ${S}.steps s WHERE s.event_id = p_event ORDER BY s.seq DESC LIMIT 1;
  IF NOT FOUND THEN v_seq := 0; v_prev := pg_catalog.repeat('0', 64); END IF;
  v_attempt := 0;
  IF p_phase IN ('INTENT', 'RESULT') THEN
    -- the latest attempt of this kind in this generation (attempts are numbered 1, 2, ... and append-only)
    SELECT coalesce(max(s.attempt), 0) INTO v_attempt FROM ${S}.steps s WHERE s.event_id = p_event AND s.generation = d.generation AND s.kind = p_kind AND s.phase = 'INTENT';
    IF p_phase = 'INTENT' THEN
      IF v_attempt > 0 THEN
        SELECT s.seq, s.outcome, s.detail INTO v_found FROM ${S}.steps s WHERE s.event_id = p_event AND s.generation = d.generation AND s.kind = p_kind AND s.attempt = v_attempt AND s.phase = 'INTENT';
        IF NOT EXISTS (SELECT 1 FROM ${S}.steps s WHERE s.event_id = p_event AND s.generation = d.generation AND s.kind = p_kind AND s.attempt = v_attempt AND s.phase = 'RESULT') THEN
          -- the attempt is still OPEN: this is a retry of the write of its INTENT (idempotent: the same step), never a new attempt
          IF v_found.detail <> p_detail THEN PERFORM ${S}.fail('STEP_CONFLICT', 'this attempt already has a different INTENT on record'); END IF;
          RETURN v_found.seq;
        END IF;
      END IF;
      v_attempt := v_attempt + 1;
      IF v_attempt > ${S}.max_attempts(p_kind) THEN PERFORM ${S}.fail('NO_FURTHER_ATTEMPT', 'no further attempt of ' || p_kind || ' is allowed in this generation (a redemption and an effect are never repeated)'); END IF;
    ELSE
      IF v_attempt = 0 THEN PERFORM ${S}.fail('NO_INTENT', 'a RESULT needs the INTENT it answers'); END IF;
      SELECT s.seq, s.outcome, s.detail INTO v_found FROM ${S}.steps s WHERE s.event_id = p_event AND s.generation = d.generation AND s.kind = p_kind AND s.attempt = v_attempt AND s.phase = 'RESULT';
      IF FOUND THEN
        -- the latest attempt already has its RESULT: a retry of the same write is the same step, a different one is a conflict
        IF v_found.outcome <> p_outcome OR v_found.detail <> p_detail THEN PERFORM ${S}.fail('STEP_CONFLICT', 'this attempt already has a different RESULT on record'); END IF;
        RETURN v_found.seq;
      END IF;
    END IF;
  END IF;
  INSERT INTO ${S}.steps (event_id, seq, generation, kind, attempt, phase, outcome, detail, prev_hash, hash) VALUES (p_event, v_seq + 1, d.generation, p_kind, v_attempt, p_phase, p_outcome, p_detail, v_prev, pg_catalog.repeat('0', 64));
  UPDATE ${S}.deliveries SET version = version + 1 WHERE event_id = p_event;
  RETURN v_seq + 1;
END
$f$;

CREATE FUNCTION ${S}.advance(p_event text, p_worker text, p_epoch bigint, p_token text, p_to text, p_reason text, p_ticket jsonb, p_ticket_expires timestamptz, p_decision_sequence bigint)
RETURNS TABLE (out_state text, out_version bigint) LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
  s pg_catalog.record;
  v_ep pg_catalog.text;
  v_ok pg_catalog.bool;
  v_from pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  IF p_to IS NULL OR NOT (p_to = ANY (ARRAY[${list(STATES)}])) THEN PERFORM ${S}.fail('INVALID_INPUT', 'unknown target state'); END IF;
  d := ${S}.locked_claim(p_event, p_worker, p_epoch, p_token);
  v_from := d.state;
  IF d.state IN ('BLOCKED', 'NEEDS_RECONCILIATION') THEN PERFORM ${S}.fail('OPERATOR_OWNED', 'a delivery that waits for an operator is moved by an operator only'); END IF;
  IF p_to = 'REDEEMED_BLOCKED' AND EXISTS (SELECT 1 FROM ${S}.steps st WHERE st.event_id = p_event AND st.generation = d.generation AND st.kind IN ('EFFECT', 'EFFECT_LOOKUP')) THEN
    PERFORM ${S}.fail('EFFECT_ALREADY_STARTED', 'REDEEMED_BLOCKED means that no effect was started: an effect step is on record');
  END IF;
  -- a ticket is given up only when the DATABASE says it has expired (a GATE step that claims it is not enough)
  IF p_to = 'ATTEMPTED' AND d.state = 'AUTHORIZED' AND d.ticket_expires_at > pg_catalog.clock_timestamp() THEN PERFORM ${S}.fail('TICKET_STILL_VALID', 'the ticket has not expired yet'); END IF;
  IF p_to = 'CLOSED_BY_OPERATOR' THEN PERFORM ${S}.fail('OPERATOR_ONLY', 'only an operator closes a delivery'); END IF;
  IF NOT ${S}.transition_allowed(d.state, p_to) THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'illegal transition ' || d.state || ' -> ' || p_to); END IF;
  IF p_to IN ('BLOCKED', 'NEEDS_RECONCILIATION') THEN PERFORM ${S}.require_match(p_reason, '${REASON_RE}', 'reason code'); ELSIF p_reason IS NOT NULL THEN PERFORM ${S}.fail('INVALID_INPUT', 'a reason is only given when blocking or opening a reconciliation'); END IF;
  -- the ticket travels only with AUTHORIZED, and only if it is Authority's ticket FOR THIS ACTION at THIS enforcement point
  IF p_to = 'AUTHORIZED' THEN
    IF p_ticket IS NULL OR pg_catalog.jsonb_typeof(p_ticket) <> 'object' OR p_ticket_expires IS NULL OR p_decision_sequence IS NULL OR p_decision_sequence < 0 THEN PERFORM ${S}.fail('INVALID_TICKET', 'AUTHORIZED needs the ticket, its expiry and its decision sequence'); END IF;
    IF octet_length(p_ticket::pg_catalog.text) > ${L.maxStepDetailBytes} THEN PERFORM ${S}.fail('INVALID_TICKET', 'ticket too large'); END IF;
    IF p_ticket->>'actionId' IS DISTINCT FROM d.action_id THEN PERFORM ${S}.fail('TICKET_MISMATCH', 'the ticket is not for this action id'); END IF;
    IF p_ticket->>'enforcementPointId' IS DISTINCT FROM (SELECT c.enforcement_point_id FROM ${S}.config c) THEN PERFORM ${S}.fail('TICKET_MISMATCH', 'the ticket is for another enforcement point'); END IF;
    IF coalesce(p_ticket->>'capabilityId', '') = '' OR coalesce(p_ticket->>'agentId', '') = '' OR coalesce(p_ticket->>'fingerprint', '') = '' THEN PERFORM ${S}.fail('INVALID_TICKET', 'the ticket lacks its capability, agent or fingerprint'); END IF;
    -- the ticket must say the same as the database: the agent of the registered action, the expiry and the decision sequence it is stored with
    IF p_ticket->>'agentId' IS DISTINCT FROM (SELECT (a.action_text::pg_catalog.jsonb)->>'agentId' FROM ${S}.actions a WHERE a.run_id = d.run_id AND a.action_digest = d.action_digest) THEN PERFORM ${S}.fail('TICKET_MISMATCH', 'the ticket is for another agent than the registered action'); END IF;
    IF (p_ticket->>'expiresAt') IS NULL OR (p_ticket->>'expiresAt') !~ '${INSTANT_RE}' OR NOT pg_catalog.pg_input_is_valid(p_ticket->>'expiresAt', 'pg_catalog.timestamptz') OR (p_ticket->>'expiresAt')::pg_catalog.timestamptz <> p_ticket_expires THEN PERFORM ${S}.fail('TICKET_MISMATCH', 'the ticket expiry is not the one stored'); END IF;
    IF NOT pg_catalog.pg_input_is_valid(p_ticket->>'decisionSequence', 'pg_catalog.int8') OR (p_ticket->>'decisionSequence')::pg_catalog.int8 <> p_decision_sequence THEN PERFORM ${S}.fail('TICKET_MISMATCH', 'the ticket decision sequence is not the one stored'); END IF;
    IF p_ticket_expires <= pg_catalog.clock_timestamp() THEN PERFORM ${S}.fail('TICKET_EXPIRED', 'the ticket has already expired'); END IF;
    -- the expiry bound of a generation only grows: a ticket that is still redeemable is never replaced by one that expires earlier
    IF d.ticket_expires_at IS NOT NULL AND p_ticket_expires < d.ticket_expires_at THEN PERFORM ${S}.fail('TICKET_EXPIRY_REGRESSED', 'a new ticket cannot expire before the one this generation already held'); END IF;
  ELSIF p_ticket IS NOT NULL OR p_ticket_expires IS NOT NULL OR p_decision_sequence IS NOT NULL THEN
    PERFORM ${S}.fail('INVALID_INPUT', 'a ticket is only given with AUTHORIZED');
  END IF;
  -- EVIDENCE: the last step of this generation, not yet used for a transition, must be the one that justifies the target
  IF p_to NOT IN ('BLOCKED', 'NEEDS_RECONCILIATION') THEN
    SELECT st.seq, st.kind, st.phase, st.outcome, st.detail INTO s FROM ${S}.steps st WHERE st.event_id = p_event AND st.generation = d.generation ORDER BY st.seq DESC LIMIT 1;
    IF NOT FOUND OR s.seq <= d.last_evidence_seq THEN PERFORM ${S}.fail('NO_EVIDENCE', 'no unused step justifies this transition'); END IF;
    v_ok := CASE p_to
      WHEN 'VERIFIED' THEN s.kind = 'GATE' AND s.phase = 'OBSERVATION' AND s.detail->>'verdict' = 'OK'
      WHEN 'ATTEMPTED' THEN CASE WHEN d.state = 'AUTHORIZED' THEN s.kind = 'GATE' AND s.phase = 'OBSERVATION' AND s.detail->>'verdict' = 'TICKET_EXPIRED' ELSE s.kind = 'OUTBOX_ATTEMPT' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK' END
      WHEN 'AWAITING_AUTHORITY' THEN s.kind = 'AUTHORIZE' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_REFUSED' AND s.detail->>'status' = 'REQUIRES_APPROVAL'
      WHEN 'AUTHORIZED' THEN s.kind = 'AUTHORIZE' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK'
      WHEN 'REDEEMED' THEN (s.kind = 'REDEEM' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK') OR (s.kind = 'JOURNAL_OBSERVATION' AND s.detail->>'verdict' = 'REDEEMED_PRESENT')
      WHEN 'REDEEM_UNKNOWN' THEN s.kind = 'REDEEM' AND s.phase = 'RESULT' AND s.outcome = 'UNKNOWN'
      WHEN 'REDEEMED_BLOCKED' THEN s.kind = 'GATE' AND s.phase = 'OBSERVATION' AND s.detail->>'verdict' = 'BLOCKED'
      WHEN 'EFFECT_STARTED' THEN s.kind = 'EFFECT' AND s.phase = 'INTENT'
      WHEN 'EFFECT_CONFIRMED' THEN (s.kind = 'EFFECT' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK') OR (s.kind = 'EFFECT_LOOKUP' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK' AND coalesce(s.detail->>'receipt', '') <> '')
      WHEN 'EFFECT_REFUSED' THEN s.kind = 'EFFECT' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_REFUSED'
      WHEN 'EFFECT_UNCERTAIN' THEN (s.kind = 'EFFECT' OR s.kind = 'EFFECT_LOOKUP') AND s.phase = 'RESULT' AND s.outcome = 'UNKNOWN'
      WHEN 'REPORTED' THEN s.kind = 'REPORT' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK'
      WHEN 'DONE' THEN s.kind = 'DISPATCH_MARK' AND s.phase = 'RESULT' AND s.outcome = 'DEFINITE_OK'
      ELSE false END;
    IF NOT v_ok THEN PERFORM ${S}.fail('NO_EVIDENCE', 'the last step does not justify ' || d.state || ' -> ' || p_to); END IF;
    v_ep := s.seq::pg_catalog.text;
  END IF;
  UPDATE ${S}.deliveries SET state = p_to, version = version + 1,
    block_reason = CASE WHEN p_to = 'BLOCKED' THEN p_reason ELSE NULL END,
    ticket = CASE WHEN p_to = 'AUTHORIZED' THEN p_ticket ELSE ticket END, ticket_expires_at = CASE WHEN p_to = 'AUTHORIZED' THEN p_ticket_expires ELSE ticket_expires_at END,
    decision_sequence = CASE WHEN p_to = 'AUTHORIZED' THEN p_decision_sequence ELSE decision_sequence END,
    last_evidence_seq = CASE WHEN v_ep IS NULL THEN last_evidence_seq ELSE v_ep::pg_catalog.int4 END
  WHERE event_id = p_event RETURNING * INTO d;
  IF p_to = 'NEEDS_RECONCILIATION' THEN
    INSERT INTO ${S}.reconciliation_log (event_id, action, reason, actor, note, evidence) VALUES (p_event, 'OPEN', p_reason, p_worker, NULL, pg_catalog.jsonb_build_object('fromState', pg_catalog.to_jsonb(v_from), 'generation', d.generation));
  END IF;
  RETURN QUERY SELECT d.state, d.version;
END
$f$;

-- OPERATOR decisions: audited, never automatic; they need a delivery with no live claim.
CREATE FUNCTION ${S}.close_delivery(p_event text, p_actor text, p_note text, p_evidence jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_match(p_event, '${EVENT_RE}', 'event id');
  PERFORM ${S}.require_match(p_actor, '${ACTOR_RE}', 'actor id');
  IF p_note IS NULL OR char_length(p_note) NOT BETWEEN 10 AND 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'a note of 10 to 2000 characters is required'); END IF;
  IF p_evidence IS NULL OR pg_catalog.jsonb_typeof(p_evidence) <> 'object' OR p_evidence = '{}'::pg_catalog.jsonb OR octet_length(p_evidence::pg_catalog.text) > ${L.maxEvidenceBytes} THEN PERFORM ${S}.fail('INVALID_INPUT', 'non-empty evidence (a bounded JSON object) is required'); END IF;
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('DELIVERY_NOT_FOUND', 'no such delivery'); END IF;
  IF d.state = 'CLOSED_BY_OPERATOR' THEN RETURN true; END IF;
  IF NOT ${S}.transition_allowed(d.state, 'CLOSED_BY_OPERATOR') THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'a delivery in state ' || d.state || ' cannot be closed by an operator'); END IF;
  IF d.claim_epoch > 0 AND NOT d.claim_released AND d.lease_expires_at > pg_catalog.clock_timestamp() THEN PERFORM ${S}.fail('CLAIM_HELD', 'a worker holds a live claim on this delivery'); END IF;
  UPDATE ${S}.deliveries SET state = 'CLOSED_BY_OPERATOR', block_reason = NULL, version = version + 1 WHERE event_id = p_event;
  INSERT INTO ${S}.reconciliation_log (event_id, action, reason, actor, note, evidence) VALUES (p_event, 'CLOSE', 'CLOSED_BY_OPERATOR', p_actor, p_note, p_evidence || pg_catalog.jsonb_build_object('fromState', pg_catalog.to_jsonb(d.state)));
  RETURN false;
END
$f$;

CREATE FUNCTION ${S}.bump_generation(p_event text, p_actor text, p_reason text, p_evidence jsonb)
RETURNS TABLE (out_generation integer, out_action_id text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
DECLARE
  d ${S}.deliveries%ROWTYPE;
  v_new pg_catalog.text;
  v_blocker pg_catalog.text;
BEGIN
  PERFORM ${S}.require_read_committed();
  PERFORM ${S}.require_match(p_event, '${EVENT_RE}', 'event id');
  PERFORM ${S}.require_match(p_actor, '${ACTOR_RE}', 'actor id');
  IF p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 10 AND 2000 THEN PERFORM ${S}.fail('INVALID_INPUT', 'a reason of 10 to 2000 characters is required'); END IF;
  IF p_evidence IS NULL OR pg_catalog.jsonb_typeof(p_evidence) <> 'object' OR octet_length(p_evidence::pg_catalog.text) > ${L.maxEvidenceBytes} OR coalesce(p_evidence->>'basis', '') = '' THEN PERFORM ${S}.fail('INVALID_INPUT', 'evidence with a "basis" is required'); END IF;
  SELECT * INTO d FROM ${S}.deliveries x WHERE x.event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN PERFORM ${S}.fail('DELIVERY_NOT_FOUND', 'no such delivery'); END IF;
  IF d.state NOT IN ('BLOCKED', 'NEEDS_RECONCILIATION') THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'a new generation starts from BLOCKED or NEEDS_RECONCILIATION'); END IF;
  IF d.state = 'BLOCKED' AND d.block_reason <> 'TICKET_EXHAUSTED' THEN PERFORM ${S}.fail('ILLEGAL_TRANSITION', 'only a delivery blocked for TICKET_EXHAUSTED may start a new generation'); END IF;
  IF d.claim_epoch > 0 AND NOT d.claim_released AND d.lease_expires_at > pg_catalog.clock_timestamp() THEN PERFORM ${S}.fail('CLAIM_HELD', 'a worker holds a live claim on this delivery'); END IF;
  -- NEVER on the mere absence of a redemption event, and never after a redemption or an effect: see generation_blockers (one definition, also enforced by the guard trigger)
  v_blocker := ${S}.generation_blockers(p_event);
  IF v_blocker IS NOT NULL THEN PERFORM ${S}.fail(v_blocker, 'a new generation is refused: ' || v_blocker); END IF;
  IF d.generation >= 2147483647 THEN PERFORM ${S}.fail('INVALID_INPUT', 'generation overflow'); END IF;
  v_new := ${S}.derive_action_id(d.run_id, d.action_digest, d.generation + 1);
  INSERT INTO ${S}.generations (event_id, generation, previous_action_id, new_action_id, decided_by, reason, evidence) VALUES (p_event, d.generation + 1, d.action_id, v_new, p_actor, p_reason, p_evidence);
  UPDATE ${S}.deliveries SET generation = generation + 1, action_id = v_new, state = 'VERIFIED', block_reason = NULL, ticket = NULL, ticket_expires_at = NULL, decision_sequence = NULL, version = version + 1 WHERE event_id = p_event RETURNING * INTO d;
  INSERT INTO ${S}.reconciliation_log (event_id, action, reason, actor, note, evidence) VALUES (p_event, 'CLOSE', 'GENERATION_BUMPED', p_actor, p_reason, p_evidence);
  RETURN QUERY SELECT d.generation, d.action_id;
END
$f$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${S} FROM PUBLIC;
RESET ROLE;
`;
}

/**
 * Grants. Four DISTINCT roles, none of them the owner, none "public": a role can call the functions of its own family and read the tables, nothing else. The tables carry no
 * INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER privilege for anyone but the owner, no sequence is granted, and the claim token hash is not readable.
 */
export function dispatcherGrantsSql(schema: string, owner: string, roles: DispatcherRoles): string {
  const S = assertIdentifier(schema, "schema name");
  assertIdentifier(owner, "owner role");
  const names = Object.values(roles).map((r) => assertIdentifier(r, "role name"));
  if (names.length !== 4 || new Set([...names, owner]).size !== 5) throw new Error("the owner and the four application roles must all be distinct roles");
  const lines = names.map((role) => `ALTER ROLE ${role} SET lock_timeout = '5s'; ALTER ROLE ${role} SET statement_timeout = '15s'; ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '30s';`);
  lines.push(`SET LOCAL ROLE ${owner};`);
  for (const role of names) {
    lines.push(`GRANT USAGE ON SCHEMA ${S} TO ${role};`,
      `GRANT SELECT ON ${S}.schema_info, ${S}.config, ${S}.actions, ${S}.steps, ${S}.generations, ${S}.reconciliation_log TO ${role};`,
      `GRANT SELECT (event_id, run_id, action_digest, generation, action_id, idempotency_key, state, version, coordinator_epoch, claim_worker_id, claim_epoch, lease_expires_at, claim_released, ticket, ticket_expires_at, decision_sequence, block_reason, last_evidence_seq, created_at, updated_at) ON ${S}.deliveries TO ${role};`);
  }
  for (const family of ["ingest", "worker", "operator"] as const) for (const fn of ROLE_FUNCTIONS[family]) lines.push(`GRANT EXECUTE ON FUNCTION ${S}.${fn} TO ${roles[family]};`);
  lines.push("RESET ROLE;");
  return lines.join("\n");
}
