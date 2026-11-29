/**
 * Child-process worker for tests/coordinator/processes.test.ts: a REAL OS process with its own pg connections, connected as the worker role.
 * Usage: node --import tsx coordinatorWorker.ts <mode> <schema> <runId> <workerId> [arg]
 * Env: WORKER_URL. Protocol (stdout lines): READY | CLAIMED <epoch> | RESULT <json> | MIDWRITE
 *   claim            wait for "go", claim the run (arg = leaseMs), print RESULT
 *   claim-complete   claim (arg = leaseMs), print CLAIMED, then wait for "complete" and complete the decision, print RESULT
 *   decide           wait for "go", record an APPROVE (arg = reviewer id) or REJECT (arg = "!reviewer"), print RESULT
 *   midwrite         BEGIN; record an approve decision and move the run; print MIDWRITE; hang with the row lock until SIGKILL
 */
import { createInterface } from "node:readline";
import { Pool } from "pg";
import { CoordinatorError, CoordinatorStore } from "../../../src/coordinator/index.js";

const [mode, schema, runId, workerId, arg] = process.argv.slice(2) as [string, string, string, string, string | undefined];
const pool = new Pool({ connectionString: process.env.WORKER_URL, max: 2 });
const store = new CoordinatorStore(pool, { schema });
await pool.query("SELECT 1");
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async (): Promise<string> => (await lines.next()).value as string;
const show = (v: unknown): void => console.log(`RESULT ${JSON.stringify(v)}`);
const outcome = async <T,>(f: () => Promise<T>): Promise<unknown> => { try { return { ok: true, value: await f() }; } catch (e) { return { ok: false, code: e instanceof CoordinatorError ? e.code : String(e) }; } };

if (mode === "claim") {
  console.log("READY");
  await next();
  show(await outcome(() => store.claimRun({ runId, workerId, leaseMs: Number(arg) })));
} else if (mode === "claim-complete") {
  const claim = await store.claimRun({ runId, workerId, leaseMs: Number(arg) });
  console.log(`CLAIMED ${claim.fencingEpoch}`);
  await next();
  show(await outcome(() => store.completeDecision({ runId, workerId, fencingEpoch: claim.fencingEpoch, result: { by: workerId } })));
} else if (mode === "decide") {
  console.log("READY");
  await next();
  const reject = (arg ?? "").startsWith("!");
  const reviewerId = reject ? (arg ?? "").slice(1) : (arg ?? "");
  show(await outcome(() => store.recordDecision({ runId, decisionId: `${reviewerId}-${reject ? "no" : "yes"}-${workerId}`, kind: reject ? "REJECT" : "APPROVE", reviewerId })));
} else if (mode === "midwrite") {
  const c = await pool.connect();
  await c.query("BEGIN");
  await c.query(`SELECT * FROM ${schema}.runs WHERE run_id = $1 FOR UPDATE`, [runId]);
  await c.query(`INSERT INTO ${schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) VALUES ($1, 'doomed', 'APPROVE', 'ghost', 'HOST_ASSERTED', true, 'APPLIED', 'AWAITING_APPROVAL', 'APPROVED')`, [runId]);
  await c.query(`UPDATE ${schema}.runs SET state = 'APPROVED', version = version + 1 WHERE run_id = $1`, [runId]);
  console.log("MIDWRITE");
  await new Promise(() => undefined); // until SIGKILL
}
await pool.end();
process.exit(0);
