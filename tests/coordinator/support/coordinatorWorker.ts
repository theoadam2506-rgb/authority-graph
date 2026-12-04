/**
 * Child-process worker for tests/coordinator/processes.test.ts: a REAL OS process with its own pg connections, connected AS the application roles (worker / reviewer), never as an owner.
 * Usage: node --import tsx coordinatorWorker.ts <mode> <schema> <runId> <workerId> [arg] [claimToken]
 * Env: WORKER_URL, REVIEWER_URL. Protocol (stdout lines): READY | CLAIMED <epoch> | RESULT <json> | MIDWRITE
 *   claim            wait for "go", claim the run (arg = leaseMs), print RESULT
 *   claim-complete   claim (arg = leaseMs), print CLAIMED, then wait for "complete" and complete the decision, print RESULT
 *   decide           wait for "go", record an APPROVE (arg = reviewer id) or REJECT (arg = "!reviewer"), print RESULT
 *   midwrite         BEGIN; call record_decision (an approval that moves the run) WITHOUT committing; print MIDWRITE; hang holding the row lock until SIGKILL
 */
import { createInterface } from "node:readline";
import { Pool } from "pg";
import { CoordinatorError, CoordinatorStore, newClaimToken } from "../../../src/coordinator/index.js";

const [mode, schema, runId, workerId, arg, tokenArg] = process.argv.slice(2) as [string, string, string, string, string | undefined, string | undefined];
const worker = new Pool({ connectionString: process.env.WORKER_URL, max: 2 });
const reviewer = new Pool({ connectionString: process.env.REVIEWER_URL, max: 2 });
const store = new CoordinatorStore({ requester: worker, reviewer, worker, dispatcher: worker, operator: worker, reader: worker }, { schema });
const claimToken = tokenArg ?? newClaimToken();
await Promise.all([worker.query("SELECT 1"), reviewer.query("SELECT 1")]);
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async (): Promise<string> => (await lines.next()).value as string;
const show = (v: unknown): void => console.log(`RESULT ${JSON.stringify(v)}`);
const outcome = async <T,>(f: () => Promise<T>): Promise<unknown> => { try { return { ok: true, value: await f() }; } catch (e) { return { ok: false, code: e instanceof CoordinatorError ? e.code : String(e) }; } };

if (mode === "claim") {
  console.log("READY");
  await next();
  show(await outcome(() => store.claimRun({ runId, workerId, claimToken, leaseMs: Number(arg) })));
} else if (mode === "claim-complete") {
  const claim = await store.claimRun({ runId, workerId, claimToken, leaseMs: Number(arg) });
  console.log(`CLAIMED ${claim.fencingEpoch}`);
  await next();
  show(await outcome(() => store.completeDecision({ runId, workerId, claimToken, fencingEpoch: claim.fencingEpoch, action: `{"action":"test","run":"${runId}"}`, result: { by: workerId } })));
} else if (mode === "decide") {
  console.log("READY");
  await next();
  const reject = (arg ?? "").startsWith("!");
  const reviewerId = reject ? (arg ?? "").slice(1) : (arg ?? "");
  show(await outcome(() => store.recordDecision({ runId, decisionId: `${reviewerId}-${reject ? "no" : "yes"}-${workerId}`, kind: reject ? "REJECT" : "APPROVE", reviewerId })));
} else if (mode === "midwrite") {
  const c = await reviewer.connect();
  await c.query("BEGIN");
  await c.query(`SELECT * FROM ${schema}.record_decision($1, 'doomed', 'APPROVE', 'ghost', NULL, NULL)`, [runId]);
  console.log("MIDWRITE");
  await new Promise(() => undefined); // until SIGKILL
}
await Promise.all([worker.end(), reviewer.end()]);
process.exit(0);
