/**
 * A connection lost at every point of every write operation, including the COMMIT whose acknowledgement never arrives (the write IS durable but the caller does
 * not know). After each interruption: no open transaction and no lock is left, nothing partial is visible, the pool still works, and a RETRY converges to the one
 * intended outcome (replay = true when the first attempt did commit). Skipped without a database; mandatory in CI.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError, type CoordinatorStore } from "../../src/coordinator/index.js";
import { approvedRun, coordinatorHarness, databaseAvailable, sleep, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

type Phase = "before BEGIN" | "after BEGIN" | "after the row lock" | "after the write" | "before COMMIT (connection lost)" | "COMMIT acknowledged by the server, answer lost";
const PHASES: Phase[] = ["before BEGIN", "after BEGIN", "after the row lock", "after the write", "before COMMIT (connection lost)", "COMMIT acknowledged by the server, answer lost"];
const DURABLE: Phase[] = ["COMMIT acknowledged by the server, answer lost"];

d("a connection lost during a coordinator write", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("loss"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown): void => { uncaught.push(e); };
  beforeAll(() => { process.on("uncaughtException", onUncaught); });
  afterAll(() => { process.off("uncaughtException", onUncaught); });

  /** A pool whose FIRST transaction loses its connection at `phase`. `lastWrite` recognizes the operation's last write statement. */
  function dyingPool(pool: Pool, phase: Phase, lastWrite: RegExp, fired: { at?: string }): Pool {
    const wrap = (c: any) => new Proxy(c, {
      get(t, p, r) {
        if (p !== "query") { const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; }
        return async (...a: any[]) => {
          const text = String(typeof a[0] === "string" ? a[0] : a[0]?.text).replace(/\s+/g, " ").trim();
          const kill = async (): Promise<void> => { const pid = Number((await t.query("SELECT pg_backend_pid() AS pid")).rows[0].pid); await h.owner.query("SELECT pg_terminate_backend($1)", [pid]); await sleep(50); fired.at = text.slice(0, 40); };
          if (fired.at === undefined && phase === "before BEGIN" && /^BEGIN/.test(text)) await kill();
          if (fired.at === undefined && phase === "before COMMIT (connection lost)" && text === "COMMIT") await kill();
          if (fired.at === undefined && phase === "COMMIT acknowledged by the server, answer lost" && text === "COMMIT") {
            await t.query(...a); // the server commits and answers...
            fired.at = "COMMIT";
            (t as any).connection.stream.destroy(); // ...and the answer never reaches the caller
            throw new Error("Connection terminated unexpectedly");
          }
          const res = await t.query(...a);
          if (fired.at === undefined) {
            if (phase === "after BEGIN" && /^BEGIN/.test(text)) await kill();
            else if (phase === "after the row lock" && /FOR UPDATE/.test(text)) await kill();
            else if (phase === "after the write" && lastWrite.test(text)) await kill();
          }
          return res;
        };
      },
    });
    return new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => wrap(await t.connect()); const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
  }

  async function expectClean(label: string): Promise<void> {
    await sleep(150);
    const open = (await h.owner.query("SELECT count(*)::int c FROM pg_stat_activity WHERE usename = $1 AND state LIKE 'idle in transaction%'", [h.workerRole])).rows[0].c;
    expect({ openTransactions: open }, label).toEqual({ openTransactions: 0 });
    await Promise.all(Array.from({ length: h.worker.totalCount + 2 }, () => h.worker.query("SELECT 1"))); // every pooled connection, and new ones, work
  }

  interface Op {
    name: string;
    lastWrite: RegExp;
    /** The run, ready for the operation. */
    prepare(): Promise<{ run: string; epoch?: number }>;
    call(store: CoordinatorStore, ctx: { run: string; epoch?: number }): Promise<{ replay: boolean }>;
    /** What must hold once the operation has been applied exactly once. */
    applied(ctx: { run: string; epoch?: number }): Promise<void>;
    /** What must hold if the operation did not commit. */
    untouched(ctx: { run: string; epoch?: number }): Promise<void>;
  }
  const count = async (sql: string, p: unknown[]): Promise<number> => (await h.owner.query(sql, p)).rows[0].n;
  const awaiting = async (sens: "ORDINARY" | "SENSITIVE" = "ORDINARY"): Promise<string> => { const r = `l${++n}`; await h.store.createRun(r); await h.store.requestApproval({ runId: r, sensitivity: sens }); return r; };
  const OPS: Op[] = [
    {
      name: "recordDecision (approve)", lastWrite: /^UPDATE .*runs/,
      prepare: async () => ({ run: await awaiting() }),
      call: async (s, { run }) => { const x = await s.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getRun(run))).toMatchObject({ state: "APPROVED", version: 2 }); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.decisions WHERE run_id = $1`, [run])).toBe(1); },
      untouched: async ({ run }) => { expect((await h.store.getRun(run))).toMatchObject({ state: "AWAITING_APPROVAL", version: 1 }); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.decisions WHERE run_id = $1`, [run])).toBe(0); },
    },
    {
      name: "recordDecision (refusal + its outbox event)", lastWrite: /^UPDATE .*runs/,
      prepare: async () => ({ run: await awaiting() }),
      call: async (s, { run }) => { const x = await s.recordDecision({ runId: run, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "r" }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("REJECTED"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(1); },
      untouched: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("AWAITING_APPROVAL"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(0); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.decisions WHERE run_id = $1`, [run])).toBe(0); },
    },
    {
      name: "claimRun", lastWrite: /^INSERT INTO .*claims/,
      prepare: async () => { const run = `l${++n}`; await approvedRun(h, run); return { run }; },
      call: async (s, { run }) => { const x = await s.claimRun({ runId: run, workerId: "w-retry", leaseMs: 60_000 }); expect(x.fencingEpoch).toBe(1); return { replay: x.replay }; },
      applied: async ({ run }) => { expect(await h.store.getClaim(run)).toMatchObject({ workerId: "w-retry", fencingEpoch: 1, released: false }); },
      untouched: async ({ run }) => { expect(await h.store.getClaim(run)).toBeUndefined(); },
    },
    {
      name: "completeDecision (decision + outbox event)", lastWrite: /^UPDATE .*runs/,
      prepare: async () => { const run = `l${++n}`; await approvedRun(h, run); const c = await h.store.claimRun({ runId: run, workerId: "w1", leaseMs: 60_000 }); return { run, epoch: c.fencingEpoch }; },
      call: async (s, { run, epoch }) => { const x = await s.completeDecision({ runId: run, workerId: "w1", fencingEpoch: epoch!, result: { n: 1 } }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("DECIDED"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(1); },
      untouched: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("APPROVED"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(0); },
    },
  ];

  for (const op of OPS) {
    it(`${op.name}: connection lost before BEGIN, after BEGIN, after the lock, after the write, before COMMIT, or with the COMMIT answer lost — nothing partial, nothing leaks, a retry converges`, { timeout: 120_000 }, async () => {
      for (const phase of PHASES) {
        const ctx = await op.prepare();
        const fired: { at?: string } = {};
        const pool = h.newWorkerPool(2);
        const dying = h.newStore(dyingPool(pool, phase, op.lastWrite, fired));
        let error: unknown;
        try { await op.call(dying, ctx); } catch (e) { error = e; }
        const label = `${op.name} @ ${phase}`;
        expect(fired.at, `${label}: the fault must have fired`).toBeDefined();
        expect(error, `${label}: the caller must see the failure`).toBeDefined();
        // honest reporting: a connection that died is never presented as an answer from the database, and once COMMIT was sent it is "may or may not be durable"
        expect((error as CoordinatorError).code, label).not.toBe("STORAGE_REJECTED");
        if (phase === "COMMIT acknowledged by the server, answer lost" || phase === "before COMMIT (connection lost)") expect((error as CoordinatorError).code, label).toBe("COMMIT_UNCERTAIN");
        // the state is EXACTLY "applied" or EXACTLY "untouched", never in between
        if (DURABLE.includes(phase)) await op.applied(ctx); else await op.untouched(ctx);
        await expectClean(label);
        // the retry converges to the one intended outcome, and says whether it was already there
        const again = await op.call(h.store, ctx);
        await op.applied(ctx);
        expect(again.replay, `${label}: replay`).toBe(DURABLE.includes(phase));
        await pool.end().catch(() => undefined);
      }
      expect(uncaught).toEqual([]);
    });
  }

  it("a NON-database failure after a write (a bug, an exception in the caller's own code path) rolls the whole transaction back: nothing is committed", async () => {
    const run = await awaiting();
    const pool = h.newWorkerPool(2);
    let armed = true;
    const flaky = new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return async (...a: any[]) => { const res = await (ct.query as any)(...a); if (armed && /^\s*INSERT INTO .*decisions/.test(String(typeof a[0] === "string" ? a[0] : a[0]?.text))) { armed = false; throw new Error("bug after the write"); } return res; }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
    await expect(h.newStore(flaky).recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).rejects.toThrow(/bug after the write/);
    expect(await h.store.listDecisions(run)).toHaveLength(0); // the decision row written before the failure was NOT committed
    expect((await h.store.getRun(run))?.version).toBe(1);
    await pool.end();
  });

  it("an error at COMMIT is classified by its SQLSTATE: a lost connection (08xxx, 57P01-57P03) is COMMIT_UNCERTAIN, an answer from the server (40001, 23505, P0001) is a definite refusal", async () => {
    const fail = (sqlstate: string): CoordinatorStore => {
      const pool = h.newWorkerPool(2);
      const faulty = new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return async (...a: any[]) => { if (String(typeof a[0] === "string" ? a[0] : a[0]?.text) === "COMMIT") throw Object.assign(new Error(`injected ${sqlstate}`), { code: sqlstate }); return (ct.query as any)(...a); }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
      return h.newStore(faulty);
    };
    for (const [sqlstate, expected] of [["08006", "COMMIT_UNCERTAIN"], ["08003", "COMMIT_UNCERTAIN"], ["57P01", "COMMIT_UNCERTAIN"], ["57P02", "COMMIT_UNCERTAIN"], ["57P03", "COMMIT_UNCERTAIN"], ["40001", "STORAGE_REJECTED"], ["23505", "STORAGE_REJECTED"], ["P0001", "STORAGE_REJECTED"]] as const) {
      const run = await awaiting();
      let error: unknown;
      try { await fail(sqlstate).recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }); } catch (e) { error = e; }
      expect((error as CoordinatorError).code, sqlstate).toBe(expected);
      expect(await h.store.listDecisions(run), `${sqlstate}: the injected error replaced the real COMMIT, so nothing was committed`).toHaveLength(0);
    }
  });

  it("a second retry after convergence changes nothing (idempotent to the end)", async () => {
    const run = await awaiting();
    for (let i = 0; i < 3; i++) await h.store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" });
    expect(await h.store.listDecisions(run)).toHaveLength(1);
    expect((await h.store.getRun(run))?.version).toBe(2);
  });
});
