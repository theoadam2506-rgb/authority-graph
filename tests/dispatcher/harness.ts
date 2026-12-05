/**
 * PostgreSQL scaffold for the dispatcher tests: one dispatcher schema per test file, a dedicated NOLOGIN owner role and four real LOGIN roles (ingest, worker, operator, reader), so privileges are tested
 * against the server and not against doubles; pools capped at the connection budget (docs/v1/PG_CONNECTION_BUDGET.md). D1 has no store class: the tests call the SQL API through `call`.
 */
import { randomBytes } from "node:crypto";
import { Pool, type QueryResult } from "pg";
import { TEST_POOL_MAX, trackPool } from "../storage/pgTestSchema.js";
import { TEST_DATABASE_URL, databaseAvailable } from "../redemption/pgHarness.js";
import { actionDigestOf } from "../../src/coordinator/index.js";
import { auditDispatcherSchema, grantDispatcherRoles, installDispatcherSchema, type DispatcherRoles } from "../../src/dispatcher/index.js";
import { canonicalize, sha256Hex } from "../../src/dispatcher/canonicalJson.js";
import { decisionEventId } from "../../src/dispatcher/ids.js";

export { TEST_DATABASE_URL, databaseAvailable };
export const ENFORCEMENT_POINT = "ep-dispatcher-test";
export type Family = keyof DispatcherRoles;

/** The canonical action envelope of a run (what a host would register): the digest is the one the coordinator would have fixed. */
export function actionFor(runId: string, args: unknown = { sku: "S-1", qty: 3 }): { text: string; digest: string } {
  const text = canonicalize({ v: 1, agentId: "agent-1", delegationId: "delegation-1", capability: { resource: "supplier-order", action: "place" }, amount: { value: 120, currency: "EUR" }, recipient: `supplier-${runId}`, args });
  return { text, digest: sha256Hex(text) };
}
// the coordinator computes the same digest over the same text
export const coordinatorDigest = (text: string): string => actionDigestOf(text);

export interface DispatcherHarness {
  readonly schema: string;
  readonly ownerRole: string;
  readonly roles: DispatcherRoles;
  readonly password: string;
  /** Administrative pool (the test cluster's superuser): installation, inspection and fault injection. NEVER what an application would use. */
  readonly owner: Pool;
  readonly pools: Record<Family, Pool>;
  urlFor(role: string): string;
  newRolePool(role: string, max?: number): Pool;
  /** Calls one SQL API function as a role family: `call("worker", "advance", [..])`. */
  call(family: Family, fn: string, params: unknown[]): Promise<QueryResult>;
  /** Registers the action of a run and opens its delivery; returns the delivery identifiers. */
  openDelivery(runId: string, args?: unknown): Promise<{ eventId: string; digest: string; text: string }>;
  /** Claims one delivery as a fresh worker identity. */
  claim(eventId: string, workerId?: string): Promise<Claim>;
  step(c: Claim, kind: string, phase: string, outcome: string, detail?: Record<string, unknown>): Promise<number>;
  advance(c: Claim, to: string, extra?: { reason?: string; ticket?: unknown; ticketExpires?: Date; decisionSequence?: number }): Promise<QueryResult>;
  /** Test-only: expires the lease of a delivery NOW (superuser, triggers bypassed). */
  forceExpire(eventId: string): Promise<void>;
  /** Test-only: puts a delivery in a state with whatever columns that state needs, bypassing the guards (superuser, replication role). */
  forceState(eventId: string, state: string, patch?: Record<string, unknown>): Promise<void>;
  /** Test-only: moves the expiry of the delivery's ticket to `ms` milliseconds in the past (the journal window W is counted from it): stands for time that has passed. */
  ageTicket(eventId: string, ms: number): Promise<void>;
  /** Drives a freshly claimed delivery through the LEGITIMATE steps to `target` (a state of the happy path), returning the ticket it used. */
  drive(c: Claim, target: string): Promise<{ actionId: string }>;
  close(): Promise<void>;
}
export interface Claim { readonly eventId: string; readonly workerId: string; readonly token: string; readonly epoch: number }

export function newToken(): string { return randomBytes(32).toString("base64url"); }

export async function dispatcherHarness(label: string, options: { journalWindowMs?: number } = {}): Promise<DispatcherHarness> {
  const tag = `${label.replace(/[^a-z0-9]/gi, "_").toLowerCase().slice(0, 12)}_${randomBytes(4).toString("hex")}`;
  const schema = `disp_${tag}`;
  const ownerRole = `do_${tag}`;
  const roles: DispatcherRoles = { ingest: `di_${tag}`, worker: `dw_${tag}`, operator: `dx_${tag}`, reader: `dr_${tag}` };
  const password = randomBytes(8).toString("hex");
  const owner = trackPool(new Pool({ connectionString: TEST_DATABASE_URL, max: 2 }));
  owner.on("error", () => undefined);
  const auditOptions = { enforcementPointId: ENFORCEMENT_POINT, ...(options.journalWindowMs === undefined ? {} : { journalWindowMs: options.journalWindowMs }) };
  const cleanup = async (): Promise<void> => {
    await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    for (const r of [...Object.values(roles), ownerRole]) await owner.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
    await owner.end().catch(() => undefined);
  };
  try {
    await owner.query(`CREATE ROLE ${ownerRole} NOLOGIN`);
    for (const r of Object.values(roles)) await owner.query(`CREATE ROLE ${r} LOGIN PASSWORD '${password}'`);
    await installDispatcherSchema(owner, { schema, owner: ownerRole, ...auditOptions });
    await grantDispatcherRoles(owner, schema, ownerRole, roles);
    // every test file starts from a schema that the audit accepts; the mutation run switches this off (DISPATCHER_TEST_NO_AUDIT=1) so that a mutant is killed by a BEHAVIOUR test
    if (process.env.DISPATCHER_TEST_NO_AUDIT !== "1") {
      const violations = await auditDispatcherSchema(owner, schema, ownerRole, roles, auditOptions);
      if (violations.length > 0) throw new Error(`the freshly installed schema fails its own audit:\n - ${violations.join("\n - ")}`);
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  const urlFor = (role: string): string => { const u = new URL(TEST_DATABASE_URL); u.username = role; u.password = password; return u.toString(); };
  const all: Pool[] = [];
  const newRolePool = (role: string, max = 2): Pool => { const p = trackPool(new Pool({ connectionString: urlFor(role), max, idleTimeoutMillis: 2_000 })); p.on("error", () => undefined); all.push(p); return p; };
  const pools = { ingest: newRolePool(roles.ingest, 1), worker: newRolePool(roles.worker, TEST_POOL_MAX), operator: newRolePool(roles.operator, 2), reader: newRolePool(roles.reader, 1) } as Record<Family, Pool>;
  let n = 0;
  const h: DispatcherHarness = {
    schema, ownerRole, roles, password, owner, pools, urlFor, newRolePool,
    async call(family, fn, params) {
      const marks = params.map((_, i) => `$${i + 1}`).join(", ");
      const c = await pools[family].connect();
      try {
        await c.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const r = await c.query(`SELECT * FROM ${schema}.${fn}(${marks})`, params as never[]);
        await c.query("COMMIT");
        return r;
      } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); }
    },
    async openDelivery(runId, args) {
      const { text, digest } = actionFor(runId, args);
      await h.call("ingest", "register_action", [runId, digest, text]);
      const eventId = decisionEventId(runId);
      await h.call("worker", "open_delivery", [eventId, runId, digest, 1]);
      return { eventId, digest, text };
    },
    async claim(eventId, workerId = `w${++n}`) {
      const token = newToken();
      const r = await h.call("worker", "claim_delivery", [workerId, token, 60_000, eventId]);
      return { eventId, workerId, token, epoch: Number(r.rows[0].out_epoch) };
    },
    async step(c, kind, phase, outcome, detail = {}) {
      const r = await h.call("worker", "record_step", [c.eventId, c.workerId, c.epoch, c.token, kind, phase, outcome, JSON.stringify(detail)]);
      return Number(r.rows[0].record_step);
    },
    async advance(c, to, extra = {}) {
      return h.call("worker", "advance", [c.eventId, c.workerId, c.epoch, c.token, to, extra.reason ?? null, extra.ticket === undefined ? null : JSON.stringify(extra.ticket), extra.ticketExpires ?? null, extra.decisionSequence ?? null]);
    },
    async forceExpire(eventId) {
      const c = await owner.connect();
      try {
        await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica");
        await c.query(`UPDATE ${schema}.deliveries SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE event_id = $1`, [eventId]);
        await c.query("COMMIT");
      } finally { c.release(); }
    },
    async forceState(eventId, state, patch = {}) {
      const c = await owner.connect();
      try {
        await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica");
        const cols = Object.keys(patch);
        const sets = ["state = $2", ...cols.map((k, i) => `${k} = $${i + 3}`)].join(", ");
        await c.query(`UPDATE ${schema}.deliveries SET ${sets} WHERE event_id = $1`, [eventId, state, ...cols.map((k) => patch[k])]);
        await c.query("COMMIT");
      } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); }
    },
    async ageTicket(eventId, ms) {
      const c = await owner.connect();
      try {
        await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica");
        await c.query(`UPDATE ${schema}.deliveries SET ticket_expires_at = clock_timestamp() - ($2 || ' milliseconds')::interval WHERE event_id = $1`, [eventId, String(ms)]);
        await c.query("COMMIT");
      } finally { c.release(); }
    },
    async drive(c, target) {
      const order = ["VERIFIED", "ATTEMPTED", "AUTHORIZED", "REDEEMED", "EFFECT_STARTED", "EFFECT_CONFIRMED", "REPORTED", "DONE"];
      if (!order.includes(target)) throw new Error(`cannot drive to ${target}`);
      const row = (await owner.query(`SELECT action_id FROM ${schema}.deliveries WHERE event_id = $1`, [c.eventId])).rows[0];
      const actionId = row.action_id as string;
      for (const to of order) {
        if (to === "VERIFIED") { await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" }); await h.advance(c, "VERIFIED"); }
        if (to === "ATTEMPTED") { await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING"); await h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_OK", { attempts: 1 }); await h.advance(c, "ATTEMPTED"); }
        if (to === "AUTHORIZED") { await h.step(c, "AUTHORIZE", "INTENT", "PENDING"); await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_OK", { status: "AUTHORIZED" }); await h.advance(c, "AUTHORIZED", { ...ticketFor(actionId) }); }
        if (to === "REDEEMED") { await h.step(c, "REDEEM", "INTENT", "PENDING"); await h.step(c, "REDEEM", "RESULT", "DEFINITE_OK", { status: "REDEEMED" }); await h.advance(c, "REDEEMED"); }
        if (to === "EFFECT_STARTED") { await h.step(c, "EFFECT", "INTENT", "PENDING"); await h.advance(c, "EFFECT_STARTED"); }
        if (to === "EFFECT_CONFIRMED") { await h.step(c, "EFFECT", "RESULT", "DEFINITE_OK", { receipt: "r-1" }); await h.advance(c, "EFFECT_CONFIRMED"); }
        if (to === "REPORTED") { await h.step(c, "REPORT", "INTENT", "PENDING"); await h.step(c, "REPORT", "RESULT", "DEFINITE_OK"); await h.advance(c, "REPORTED"); }
        if (to === "DONE") { await h.step(c, "DISPATCH_MARK", "INTENT", "PENDING"); await h.step(c, "DISPATCH_MARK", "RESULT", "DEFINITE_OK"); await h.advance(c, "DONE"); }
        if (to === target) return { actionId };
      }
      return { actionId };
    },
    async close() {
      for (const p of all) await p.end().catch(() => undefined);
      await cleanup();
    },
  };
  return h;
}

export const TICKET_FIELDS = (actionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  capabilityId: "cap-1", actionId, agentId: "agent-1", enforcementPointId: ENFORCEMENT_POINT, expiresAt: new Date(Date.now() + 600_000).toISOString(), fingerprint: "f".repeat(16), decisionSequence: 7, grantedChain: [], ...extra,
});
/** The ticket as Authority would return it, with the three values the database cross-checks (expiry, decision sequence, agent) consistent. */
export function ticketFor(actionId: string, over: { agentId?: string; expiresAt?: Date; decisionSequence?: number; fields?: Record<string, unknown> } = {}): { ticket: Record<string, unknown>; ticketExpires: Date; decisionSequence: number } {
  const expiresAt = over.expiresAt ?? new Date(Date.now() + 600_000);
  const decisionSequence = over.decisionSequence ?? 7;
  return { ticket: TICKET_FIELDS(actionId, { agentId: over.agentId ?? "agent-1", expiresAt: expiresAt.toISOString(), decisionSequence, ...(over.fields ?? {}) }), ticketExpires: expiresAt, decisionSequence };
}
/** A journal observation that ESTABLISHES the absence of a redemption (complete, continuous, read at a stated time). */
export const absentEstablished = (readAt: Date = new Date(), extra: Record<string, unknown> = {}): Record<string, unknown> => ({ verdict: "ABSENT_ESTABLISHED", complete: true, continuous: true, highestSequence: 41, events: 41, readAt: readAt.toISOString(), ...extra });
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { const err = e as { code?: string; detail?: string; message: string }; return err.code === "CR001" ? (err.detail ?? "CR001") : `${err.code ?? "ERR"}:${err.message}`; }
  return "NO_ERROR";
}
