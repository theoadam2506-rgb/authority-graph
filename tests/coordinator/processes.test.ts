/**
 * The coordinator across REAL OS processes: exclusion and fencing must come from the database, not from anything inside a process. Includes SIGKILL (a crash in the
 * middle of a transaction, a crash while holding a lease) and a paused-then-resumed worker (SIGSTOP/SIGCONT) that wakes up fenced out. Skipped without a database;
 * mandatory in CI.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approvedRun, coordinatorHarness, databaseAvailable, sleep, TEST_DATABASE_URL, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);
const WORKER = fileURLToPath(new URL("./support/coordinatorWorker.ts", import.meta.url));

interface Child { child: ChildProcessWithoutNullStreams; lines: string[]; waitFor(prefix: string): Promise<string>; send(line: string): void; exited: Promise<void>; result(): Promise<{ ok: boolean; code?: string; value?: any }> }
function start(h: CoordinatorHarness, mode: string, runId: string, workerId: string, arg?: string): Child {
  const child = spawn(process.execPath, ["--import", "tsx", WORKER, mode, h.schema, runId, workerId, ...(arg === undefined ? [] : [arg])], { env: { ...process.env, TEST_DATABASE_URL, WORKER_URL: h.workerUrl }, stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  const waiters: { prefix: string; resolve: (l: string) => void }[] = [];
  let buffer = "";
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
  child.stdout.on("data", (c: Buffer) => {
    buffer += c.toString();
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); lines.push(line);
      for (const w of [...waiters]) if (line.startsWith(w.prefix)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(line); }
    }
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const closed = new Promise<string>((resolve) => child.once("close", (code, signal) => resolve(`exit code ${String(code)}${signal ? ` signal ${signal}` : ""}; stderr: ${stderr.slice(0, 800) || "(empty)"}`)));
  const waitFor = (prefix: string): Promise<string> => new Promise((resolve, reject) => {
    const seen = lines.find((l) => l.startsWith(prefix));
    if (seen !== undefined) return resolve(seen);
    waiters.push({ prefix, resolve });
    void closed.then((why) => reject(new Error(`worker exited before "${prefix}": ${why}`)));
  });
  return { child, lines, waitFor, send: (l) => child.stdin.write(`${l}\n`), exited, result: async () => JSON.parse((await waitFor("RESULT")).slice("RESULT ".length)) };
}

d("coordinator across real OS processes", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("procs"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const outboxCount = async (r: string): Promise<number> => (await h.owner.query(`SELECT count(*)::int AS n FROM ${h.schema}.outbox WHERE run_id = $1`, [r])).rows[0].n;

  it("6 processes released at once claim the same run: exactly one holds epoch 1, five are refused with CLAIM_HELD", async () => {
    const r = `p${++n}`;
    await approvedRun(h, r);
    const kids = Array.from({ length: 6 }, (_, i) => start(h, "claim", r, `proc${i}`, "60000"));
    await Promise.all(kids.map((k) => k.waitFor("READY")));
    for (const k of kids) k.send("go");
    const results = await Promise.all(kids.map((k) => k.result()));
    await Promise.all(kids.map((k) => k.exited));
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.filter((x) => x.ok)[0]?.value.fencingEpoch).toBe(1);
    expect(results.filter((x) => !x.ok).every((x) => x.code === "CLAIM_HELD")).toBe(true);
  }, 90_000);

  it("a worker SIGKILLed while holding its lease: nobody else can take the run until the lease expires, then another process takes epoch 2 and completes exactly once", async () => {
    const r = `p${++n}`;
    await approvedRun(h, r);
    const victim = start(h, "claim-complete", r, "victim", "1500");
    await victim.waitFor("CLAIMED 1");
    victim.child.kill("SIGKILL");
    await victim.exited;
    await expect(h.store.claimRun({ runId: r, workerId: "heir", leaseMs: 60_000 })).rejects.toMatchObject({ code: "CLAIM_HELD" }); // the lease outlives the process
    await sleep(1700);
    const heir = await h.store.claimRun({ runId: r, workerId: "heir", leaseMs: 60_000 });
    expect(heir.fencingEpoch).toBe(2);
    await h.store.completeDecision({ runId: r, workerId: "heir", fencingEpoch: 2, result: { by: "heir" } });
    expect(await outboxCount(r)).toBe(1);
    expect((await h.store.getOutbox(r))?.payload).toMatchObject({ result: { by: "heir" } });
  }, 90_000);

  it("a worker PAUSED past its lease (SIGSTOP) and resumed (SIGCONT) wakes up fenced out: its completion is refused (STALE_FENCING) and writes nothing; the new holder's decision stands", async () => {
    const r = `p${++n}`;
    await approvedRun(h, r);
    const sleeper = start(h, "claim-complete", r, "sleeper", "800");
    await sleeper.waitFor("CLAIMED 1");
    sleeper.child.kill("SIGSTOP"); // frozen mid-flight, believing it still holds the lease
    await sleep(1000);
    const heir = await h.store.claimRun({ runId: r, workerId: "heir", leaseMs: 60_000 });
    expect(heir.fencingEpoch).toBe(2);
    await h.store.completeDecision({ runId: r, workerId: "heir", fencingEpoch: 2, result: { by: "heir" } });
    sleeper.child.kill("SIGCONT");
    sleeper.send("complete");
    expect(await sleeper.result()).toMatchObject({ ok: false, code: "STALE_FENCING" });
    await sleeper.exited;
    expect(await outboxCount(r)).toBe(1);
    expect((await h.store.getOutbox(r))?.payload).toMatchObject({ result: { by: "heir" } });
    expect((await h.store.getRun(r))?.decidedFencingEpoch).toBe(2);
  }, 90_000);

  it("a process SIGKILLed in the middle of a transaction (row lock held, decision and state change written, not committed): the lock is released, NOTHING of it is visible, and another process's decision then goes through", async () => {
    const r = `p${++n}`;
    await h.store.createRun(r);
    await h.store.requestApproval({ runId: r, sensitivity: "ORDINARY" });
    const doomed = start(h, "midwrite", r, "doomed");
    await doomed.waitFor("MIDWRITE");
    const blocked = h.store.recordDecision({ runId: r, decisionId: "real", kind: "APPROVE", reviewerId: "alice" }); // queues behind the row lock
    await sleep(500);
    expect((await h.store.listDecisions(r))).toHaveLength(0); // the doomed write is not visible
    doomed.child.kill("SIGKILL");
    await doomed.exited;
    const res = await blocked;
    expect(res).toMatchObject({ applied: true, run: { state: "APPROVED", version: 2 } });
    expect((await h.store.listDecisions(r)).map((x) => x.reviewerId)).toEqual(["alice"]); // not "ghost"
  }, 90_000);

  it("7 processes decide at once on a sensitive run (duplicate approvers and a refusal): every decision is recorded, no reviewer counts twice, the refusal wins, exactly one outbox event", async () => {
    const r = `p${++n}`;
    await h.store.createRun(r);
    await h.store.requestApproval({ runId: r, sensitivity: "SENSITIVE" });
    const plan = ["alice", "alice", "bob", "carol", "dave", "!eve", "bob"];
    const kids = plan.map((who, i) => start(h, "decide", r, `proc${i}`, who));
    await Promise.all(kids.map((k) => k.waitFor("READY")));
    for (const k of kids) k.send("go");
    const results = await Promise.all(kids.map((k) => k.result()));
    await Promise.all(kids.map((k) => k.exited));
    expect(results.every((x) => x.ok)).toBe(true);
    const log = await h.store.listDecisions(r);
    expect(log).toHaveLength(7); // nothing lost, nothing silent
    expect((await h.store.getRun(r))?.state).toBe("REJECTED"); // the refusal is never ignored, whatever the interleaving
    const refusalAt = log.findIndex((x) => x.kind === "REJECT");
    expect(log[refusalAt]?.applied).toBe(true);
    expect(log.slice(refusalAt + 1).every((x) => !x.applied)).toBe(true); // what arrived after it is recorded, not applied
    const counted = log.filter((x) => x.kind === "APPROVE" && x.applied).map((x) => x.reviewerId);
    expect(new Set(counted).size).toBe(counted.length); // nobody counted twice
    expect(await outboxCount(r)).toBe(1);
  }, 90_000);
});
