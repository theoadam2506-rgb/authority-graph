/**
 * PostgreSQL scaffold for the coordinator tests: one coordinator schema per test file, two real LOGIN roles (a worker and a reader) so that privileges are tested
 * against the server and not against a double, and pools capped at TEST_POOL_MAX (the connection budget, docs/v1/PG_CONNECTION_BUDGET.md).
 */
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { TEST_POOL_MAX, trackPool } from "../storage/pgTestSchema.js";
import { TEST_DATABASE_URL, databaseAvailable } from "../redemption/pgHarness.js";
import { CoordinatorStore, grantCoordinatorRoles, installCoordinatorSchema, type CoordinatorStoreOptions } from "../../src/coordinator/index.js";

export { TEST_DATABASE_URL, databaseAvailable };

export interface CoordinatorHarness {
  readonly schema: string;
  readonly workerRole: string;
  readonly readerRole: string;
  readonly workerUrl: string;
  /** Owner (superuser of the test cluster) pool: DDL and inspection only. */
  readonly owner: Pool;
  /** Pool connected AS the worker role: what a deployment would give the coordinator process. */
  readonly worker: Pool;
  /** Pool connected AS the reader role. */
  readonly reader: Pool;
  /** The store, over the worker pool. */
  readonly store: CoordinatorStore;
  newWorkerPool(max?: number): Pool;
  newStore(pool?: Pool, options?: CoordinatorStoreOptions): CoordinatorStore;
  close(): Promise<void>;
}

function urlFor(role: string, password: string): string {
  const u = new URL(TEST_DATABASE_URL);
  u.username = role;
  u.password = password;
  return u.toString();
}

export async function coordinatorHarness(label: string, options: { approvalPolicy?: CoordinatorStoreOptions["approvalPolicy"] } = {}): Promise<CoordinatorHarness> {
  const tag = `${label.replace(/[^a-z0-9]/gi, "_").toLowerCase().slice(0, 14)}_${randomBytes(4).toString("hex")}`;
  const schema = `coord_${tag}`;
  const workerRole = `cw_${tag}`;
  const readerRole = `cr_${tag}`;
  const password = randomBytes(8).toString("hex");
  const owner = trackPool(new Pool({ connectionString: TEST_DATABASE_URL, max: TEST_POOL_MAX }));
  await owner.query(`CREATE ROLE ${workerRole} LOGIN PASSWORD '${password}'`);
  await owner.query(`CREATE ROLE ${readerRole} LOGIN PASSWORD '${password}'`);
  await installCoordinatorSchema(owner, { schema });
  await grantCoordinatorRoles(owner, schema, { worker: workerRole, reader: readerRole });
  const workerUrl = urlFor(workerRole, password);
  const worker = trackPool(new Pool({ connectionString: workerUrl, max: TEST_POOL_MAX }));
  const reader = trackPool(new Pool({ connectionString: urlFor(readerRole, password), max: 2 }));
  const extra: Pool[] = [];
  const storeOptions: CoordinatorStoreOptions = { schema, ...(options.approvalPolicy === undefined ? {} : { approvalPolicy: options.approvalPolicy }) };
  return {
    schema, workerRole, readerRole, workerUrl, owner, worker, reader,
    store: new CoordinatorStore(worker, storeOptions),
    newWorkerPool(max = TEST_POOL_MAX) {
      const p = trackPool(new Pool({ connectionString: workerUrl, max }));
      extra.push(p);
      return p;
    },
    newStore(pool = worker, o = {}) {
      return new CoordinatorStore(pool, { ...storeOptions, ...o });
    },
    async close() {
      for (const p of [worker, reader, ...extra]) await p.end().catch(() => undefined);
      await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      await owner.query(`DROP ROLE IF EXISTS ${workerRole}`).catch(() => undefined);
      await owner.query(`DROP ROLE IF EXISTS ${readerRole}`).catch(() => undefined);
      await owner.end().catch(() => undefined);
    },
  };
}

/** Drives a run to APPROVED (one or two distinct approvers per the sensitivity). */
export async function approvedRun(h: CoordinatorHarness, runId: string, sensitivity: "ORDINARY" | "SENSITIVE" = "ORDINARY"): Promise<void> {
  await h.store.createRun(runId);
  await h.store.requestApproval({ runId, sensitivity });
  await h.store.recordDecision({ runId, decisionId: "a1", kind: "APPROVE", reviewerId: "alice" });
  if (sensitivity === "SENSITIVE") await h.store.recordDecision({ runId, decisionId: "a2", kind: "APPROVE", reviewerId: "bob" });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
