/**
 * PostgreSQL scaffold for the coordinator tests: one coordinator schema per test file, a dedicated NOLOGIN owner role, five real LOGIN roles (requester, reviewer, worker, dispatcher,
 * reader) so that privileges are tested against the server and not against doubles, and pools capped at TEST_POOL_MAX (the connection budget, docs/v1/PG_CONNECTION_BUDGET.md).
 */
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { TEST_POOL_MAX, trackPool } from "../storage/pgTestSchema.js";
import { TEST_DATABASE_URL, databaseAvailable } from "../redemption/pgHarness.js";
import { CoordinatorStore, actionDigestOf, auditCoordinatorSchema, grantCoordinatorRoles, installCoordinatorSchema, newClaimToken, type ClaimIdentity, type CompleteResult, type CoordinatorPools, type CoordinatorRoles, type CoordinatorStoreOptions } from "../../src/coordinator/index.js";

/** The action every test run is approved for, unless a test says otherwise: the host serializes it, the digest fixes it at request time, the worker presents the same text at completion. */
export const actionOf = (runId: string): string => `{"action":"test","run":"${runId}"}`;
export const digestOf = (runId: string): string => actionDigestOf(actionOf(runId));

/** The store, with the two arguments that every test would otherwise repeat defaulted from the run id; a test that cares passes its own. */
export class TestStore extends CoordinatorStore {
  override requestApproval(input: Omit<Parameters<CoordinatorStore["requestApproval"]>[0], "actionDigest"> & { actionDigest?: string }): ReturnType<CoordinatorStore["requestApproval"]> {
    return super.requestApproval({ ...input, actionDigest: input.actionDigest ?? digestOf(input.runId) });
  }
  override completeDecision(input: Omit<Parameters<CoordinatorStore["completeDecision"]>[0], "action"> & { action?: string }): Promise<CompleteResult> {
    return super.completeDecision({ ...input, action: input.action ?? actionOf(input.runId) });
  }
}

export { TEST_DATABASE_URL, databaseAvailable };

export interface CoordinatorHarness {
  readonly schema: string;
  readonly ownerRole: string;
  readonly roles: CoordinatorRoles;
  readonly password: string;
  /** Administrative pool (the test cluster's superuser): installation, inspection and test-only fault injection. NEVER what an application would use. */
  readonly owner: Pool;
  readonly pools: CoordinatorPools;
  /** The store, over the five role pools. */
  readonly store: TestStore;
  urlFor(role: string): string;
  newRolePool(role: string, max?: number): Pool;
  /** A store whose pools are the harness's pools passed through `wrap` (fault injection), or fresh pools when `wrap` is omitted. */
  newStore(wrap?: (pool: Pool, family: keyof CoordinatorPools) => Pool, options?: CoordinatorStoreOptions): TestStore;
  /** Test-only: expires the lease of a run's claim NOW (a superuser with triggers bypassed), instead of sleeping. */
  forceExpire(runId: string): Promise<void>;
  close(): Promise<void>;
}

export async function coordinatorHarness(label: string, options: { ordinaryMinApprovals?: 1 | 2 } = {}): Promise<CoordinatorHarness> {
  const tag = `${label.replace(/[^a-z0-9]/gi, "_").toLowerCase().slice(0, 12)}_${randomBytes(4).toString("hex")}`;
  const schema = `coord_${tag}`;
  const ownerRole = `co_${tag}`;
  const roles: CoordinatorRoles = { requester: `cq_${tag}`, reviewer: `cv_${tag}`, worker: `cw_${tag}`, dispatcher: `cd_${tag}`, operator: `cx_${tag}`, reader: `cr_${tag}` };
  const password = randomBytes(8).toString("hex");
  const owner = trackPool(new Pool({ connectionString: TEST_DATABASE_URL, max: 2 }));
  owner.on("error", () => undefined); // an idle connection killed on purpose by a test is not an unhandled error
  const cleanup = async (): Promise<void> => {
    await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    for (const r of [...Object.values(roles), ownerRole]) await owner.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
    await owner.end().catch(() => undefined);
  };
  try {
    await owner.query(`CREATE ROLE ${ownerRole} NOLOGIN`);
    for (const r of Object.values(roles)) await owner.query(`CREATE ROLE ${r} LOGIN PASSWORD '${password}'`);
    await installCoordinatorSchema(owner, { schema, owner: ownerRole, ...(options.ordinaryMinApprovals === undefined ? {} : { ordinaryMinApprovals: options.ordinaryMinApprovals }) });
    await grantCoordinatorRoles(owner, schema, ownerRole, roles);
    // Every test file starts from a schema that the audit accepts. The mutation run switches this off (COORDINATOR_TEST_NO_AUDIT=1) so that a mutant has to be killed by the BEHAVIOUR tests, not by this
    // precondition (which would skip them all and hide which test is doing the work).
    if (process.env.COORDINATOR_TEST_NO_AUDIT !== "1") {
      const violations = await auditCoordinatorSchema(owner, schema, ownerRole, roles, options.ordinaryMinApprovals === undefined ? undefined : { ordinaryMinApprovals: options.ordinaryMinApprovals });
      if (violations.length > 0) throw new Error(`the freshly installed schema fails its own audit:\n - ${violations.join("\n - ")}`);
    }
  } catch (err) {
    await cleanup(); // a failed setup must not leave a schema and six roles behind
    throw err;
  }
  const urlFor = (role: string): string => { const u = new URL(TEST_DATABASE_URL); u.username = role; u.password = password; return u.toString(); };
  const all: Pool[] = [];
  const newRolePool = (role: string, max = 2): Pool => { const p = trackPool(new Pool({ connectionString: urlFor(role), max, idleTimeoutMillis: 2_000 })); p.on("error", () => undefined); all.push(p); return p; };
  const pools: CoordinatorPools = { requester: newRolePool(roles.requester), reviewer: newRolePool(roles.reviewer, TEST_POOL_MAX), worker: newRolePool(roles.worker, TEST_POOL_MAX), dispatcher: newRolePool(roles.dispatcher), operator: newRolePool(roles.operator), reader: newRolePool(roles.reader) };
  const storeOptions: CoordinatorStoreOptions = { schema };
  return {
    schema, ownerRole, roles, password, owner, pools,
    store: new TestStore(pools, storeOptions),
    urlFor, newRolePool,
    newStore(wrap, o = {}) {
      const mk = (family: keyof CoordinatorPools): Pool => { const base = newRolePool(roles[family], family === "reviewer" || family === "worker" ? 2 : 1); return wrap === undefined ? base : wrap(base, family); };
      return new TestStore({ requester: mk("requester"), reviewer: mk("reviewer"), worker: mk("worker"), dispatcher: mk("dispatcher"), operator: mk("operator"), reader: mk("reader") }, { ...storeOptions, ...o });
    },
    async forceExpire(runId) {
      const c = await owner.connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL session_replication_role = replica"); // superuser only: skips the guard triggers, for the test
        await c.query(`UPDATE ${schema}.claims SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE run_id = $1`, [runId]);
        await c.query("COMMIT");
      } finally { c.release(); }
    },
    async close() {
      for (const p of all) await p.end().catch(() => undefined);
      await cleanup();
    },
  };
}

export const REQUESTER = "requester1";
/** A run created by REQUESTER and driven to AWAITING_APPROVAL (and to APPROVED by alice, plus bob for a sensitive run). */
export async function awaitingRun(h: CoordinatorHarness, runId: string, sensitivity: "ORDINARY" | "SENSITIVE" = "ORDINARY", requiredApprovals?: 1 | 2): Promise<void> {
  await h.store.createRun({ runId, requestedBy: REQUESTER });
  await h.store.requestApproval({ runId, actor: REQUESTER, sensitivity, ...(requiredApprovals === undefined ? {} : { requiredApprovals }) });
}
export async function approvedRun(h: CoordinatorHarness, runId: string, sensitivity: "ORDINARY" | "SENSITIVE" = "ORDINARY"): Promise<void> {
  await awaitingRun(h, runId, sensitivity);
  await h.store.recordDecision({ runId, decisionId: "a1", kind: "APPROVE", reviewerId: "alice" });
  if (sensitivity === "SENSITIVE") await h.store.recordDecision({ runId, decisionId: "a2", kind: "APPROVE", reviewerId: "bob" });
}
export function identity(runId: string, workerId: string): ClaimIdentity {
  return { runId, workerId, claimToken: newClaimToken() };
}
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
