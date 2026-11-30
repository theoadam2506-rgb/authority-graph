/**
 * A connection lost at every point of every write operation, including the COMMIT whose acknowledgement never arrives (the write IS durable but the caller does not know). After each
 * interruption: no open transaction is left, nothing partial is visible, the pool still works, and a RETRY converges to the one intended outcome (replay = true when the first attempt
 * did commit). The error classification is tested on its own with transport errors (EPIPE, ECONNRESET) that look like SQLSTATEs and are not. Skipped without a database; mandatory in CI.
 */
import { DatabaseError, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError, classify, newClaimToken, type CoordinatorPools, type CoordinatorStore } from "../../src/coordinator/index.js";
import { REQUESTER, approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, identity, sleep, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

type Phase = "before BEGIN" | "after BEGIN" | "after the timeouts are set" | "after the write" | "before COMMIT (connection lost)" | "COMMIT acknowledged by the server, answer lost";
const PHASES: Phase[] = ["before BEGIN", "after BEGIN", "after the timeouts are set", "after the write", "before COMMIT (connection lost)", "COMMIT acknowledged by the server, answer lost"];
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

  /** A pool whose FIRST transaction loses its connection at `phase`. `lastWrite` recognizes the operation's call (its last statement before COMMIT). */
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
            throw Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
          }
          const res = await t.query(...a);
          if (fired.at === undefined) {
            if (phase === "after BEGIN" && /^BEGIN/.test(text)) await kill();
            else if (phase === "after the timeouts are set" && /^SET LOCAL lock_timeout/.test(text)) await kill();
            else if (phase === "after the write" && lastWrite.test(text)) await kill();
          }
          return res;
        };
      },
    });
    return new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => wrap(await t.connect()); const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
  }
  /** A store whose pool of ONE role family is the dying pool and whose other families are plain. */
  const dyingStore = (family: keyof CoordinatorPools, phase: Phase, lastWrite: RegExp, fired: { at?: string }): CoordinatorStore => h.newStore((pool, f) => (f === family ? dyingPool(pool, phase, lastWrite, fired) : pool));

  async function expectClean(label: string): Promise<void> {
    await sleep(150);
    const roles = Object.values(h.roles);
    const open = (await h.owner.query("SELECT count(*)::int c FROM pg_stat_activity WHERE usename = ANY($1) AND state LIKE 'idle in transaction%'", [roles])).rows[0].c;
    expect({ openTransactions: open }, label).toEqual({ openTransactions: 0 });
    await Promise.all(Array.from({ length: 4 }, () => h.store.getRun("probe"))); // every pooled connection, and new ones, work
  }

  interface Op {
    name: string;
    family: keyof CoordinatorPools;
    lastWrite: RegExp;
    prepare(): Promise<{ run: string; w?: ReturnType<typeof identity>; epoch?: number }>;
    call(store: CoordinatorStore, ctx: { run: string; w?: ReturnType<typeof identity>; epoch?: number }): Promise<{ replay: boolean }>;
    applied(ctx: { run: string; epoch?: number }): Promise<void>;
    untouched(ctx: { run: string; epoch?: number }): Promise<void>;
  }
  const count = async (sql: string, p: unknown[]): Promise<number> => (await h.owner.query(sql, p)).rows[0].n;
  const OPS: Op[] = [
    {
      name: "requestApproval", family: "requester", lastWrite: /request_approval/,
      prepare: async () => { const run = `l${++n}`; await h.store.createRun({ runId: run, requestedBy: REQUESTER }); return { run }; },
      call: async (s, { run }) => { const x = await s.requestApproval({ runId: run, actor: REQUESTER, sensitivity: "ORDINARY" }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect(await h.store.getRun(run)).toMatchObject({ state: "AWAITING_APPROVAL", version: 1 }); },
      untouched: async ({ run }) => { expect(await h.store.getRun(run)).toMatchObject({ state: "PENDING", version: 0 }); },
    },
    {
      name: "recordDecision (approve)", family: "reviewer", lastWrite: /record_decision/,
      prepare: async () => { const run = `l${++n}`; await awaitingRun(h, run); return { run }; },
      call: async (s, { run }) => { const x = await s.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect(await h.store.getRun(run)).toMatchObject({ state: "APPROVED", version: 2 }); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.decisions WHERE run_id = $1`, [run])).toBe(1); },
      untouched: async ({ run }) => { expect(await h.store.getRun(run)).toMatchObject({ state: "AWAITING_APPROVAL", version: 1 }); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.decisions WHERE run_id = $1`, [run])).toBe(0); },
    },
    {
      name: "recordDecision (refusal + its outbox event)", family: "reviewer", lastWrite: /record_decision/,
      prepare: async () => { const run = `l${++n}`; await awaitingRun(h, run); return { run }; },
      call: async (s, { run }) => { const x = await s.recordDecision({ runId: run, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "r" }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("REJECTED"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(1); },
      untouched: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("AWAITING_APPROVAL"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(0); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.decisions WHERE run_id = $1`, [run])).toBe(0); },
    },
    {
      name: "claimRun", family: "worker", lastWrite: /claim_run/,
      prepare: async () => { const run = `l${++n}`; await approvedRun(h, run); return { run, w: identity(run, "w-retry") }; },
      call: async (s, { w }) => { const x = await s.claimRun({ ...w!, leaseMs: 60_000 }); expect(x.fencingEpoch).toBe(1); return { replay: x.replay }; },
      applied: async ({ run }) => { expect(await h.store.getClaim(run)).toMatchObject({ workerId: "w-retry", fencingEpoch: 1, released: false }); },
      untouched: async ({ run }) => { expect(await h.store.getClaim(run)).toBeUndefined(); },
    },
    {
      name: "completeDecision (decision + outbox event)", family: "worker", lastWrite: /complete_decision/,
      prepare: async () => { const run = `l${++n}`; await approvedRun(h, run); const w = identity(run, "w1"); const c = await h.store.claimRun({ ...w, leaseMs: 60_000 }); return { run, w, epoch: c.fencingEpoch }; },
      call: async (s, { w, epoch }) => { const x = await s.completeDecision({ ...w!, fencingEpoch: epoch!, result: { n: 1 } }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("DECIDED"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(1); },
      untouched: async ({ run }) => { expect((await h.store.getRun(run))?.state).toBe("APPROVED"); expect(await count(`SELECT count(*)::int n FROM ${h.schema}.outbox WHERE run_id = $1`, [run])).toBe(0); },
    },
  ];

  for (const op of OPS) {
    it(`${op.name}: connection lost before BEGIN, after BEGIN, after the timeouts, after the write, before COMMIT, or with the COMMIT answer lost — nothing partial, nothing leaks, a retry converges`, { timeout: 120_000 }, async () => {
      for (const phase of PHASES) {
        const ctx = await op.prepare();
        const fired: { at?: string } = {};
        const dying = dyingStore(op.family, phase, op.lastWrite, fired);
        let error: unknown;
        try { await op.call(dying, ctx); } catch (e) { error = e; }
        const label = `${op.name} @ ${phase}`;
        expect(fired.at, `${label}: the fault must have fired`).toBeDefined();
        expect(error, `${label}: the caller must see the failure`).toBeDefined();
        // honest reporting: a connection that died is never presented as an answer from the database, and once COMMIT was sent it is "may or may not be durable"
        expect((error as CoordinatorError).code, label).not.toBe("STORAGE_REJECTED");
        if (phase === "COMMIT acknowledged by the server, answer lost" || phase === "before COMMIT (connection lost)") expect((error as CoordinatorError).code, label).toBe("COMMIT_UNCERTAIN");
        if (DURABLE.includes(phase)) await op.applied(ctx); else await op.untouched(ctx); // EXACTLY applied or EXACTLY untouched, never in between
        await expectClean(label);
        const again = await op.call(h.store, ctx);
        await op.applied(ctx);
        expect(again.replay, `${label}: replay`).toBe(DURABLE.includes(phase));
      }
      expect(uncaught).toEqual([]);
    });
  }

  it("B5: COMMIT durable but its answer lost with a Node transport error (EPIPE, ECONNRESET, ETIMEDOUT, ECONNABORTED): COMMIT_UNCERTAIN, never a definite refusal; the replay is idempotent", async () => {
    for (const nodeCode of ["EPIPE", "ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "ENOTCONN"]) {
      const run = `l${++n}`;
      await awaitingRun(h, run);
      const faulty = h.newStore((pool, family) => family !== "reviewer" ? pool : new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return async (...a: any[]) => { const res = await (ct.query as any)(...a); if (String(typeof a[0] === "string" ? a[0] : a[0]?.text) === "COMMIT") throw Object.assign(new Error(`read ${nodeCode}`), { code: nodeCode }); return res; }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool);
      const error = await faulty.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }).catch((e: unknown) => e);
      expect((error as CoordinatorError).code, nodeCode).toBe("COMMIT_UNCERTAIN");
      expect(await h.store.getRun(run), `${nodeCode}: the COMMIT really was durable`).toMatchObject({ state: "APPROVED", version: 2 });
      expect(await h.store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }), nodeCode).toMatchObject({ replay: true, applied: true, run: { state: "APPROVED", version: 2 } });
      expect(await h.store.listDecisions(run)).toHaveLength(1);
    }
  });

  it("classification: only an error that the pg driver built from a SERVER message is an answer; connection-class SQLSTATEs and every non-driver error are uncertain after COMMIT", () => {
    const server = (code: string, detail?: string): DatabaseError => Object.assign(new DatabaseError("server says no", 10, "error"), { code, severity: "ERROR", ...(detail === undefined ? {} : { detail }) });
    // definite answers
    expect((classify(server("40001"), true) as CoordinatorError).code).toBe("STORAGE_REJECTED");
    expect((classify(server("23505"), true) as CoordinatorError).code).toBe("STORAGE_REJECTED");
    expect((classify(server("P0001"), true) as CoordinatorError).code).toBe("STORAGE_REJECTED");
    expect((classify(server("CR001", "CLAIM_HELD"), true) as CoordinatorError).code).toBe("CLAIM_HELD");
    expect((classify(server("CR001", "NOT_A_CODE"), true) as CoordinatorError).code).toBe("STORAGE_REJECTED");
    expect((classify(server("55P03"), false) as CoordinatorError).code).toBe("LOCK_TIMEOUT");
    expect((classify(server("57014"), false) as CoordinatorError).code).toBe("STATEMENT_TIMEOUT");
    // the server went away: no answer
    for (const code of ["08006", "08003", "57P01", "57P02", "57P03"]) expect((classify(server(code), true) as CoordinatorError).code, code).toBe("COMMIT_UNCERTAIN");
    // Node transport errors and plain errors: 5 upper-case characters are NOT a SQLSTATE
    for (const code of ["EPIPE", "ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN"]) expect((classify(Object.assign(new Error("transport"), { code }), true) as CoordinatorError).code, code).toBe("COMMIT_UNCERTAIN");
    expect((classify(Object.assign(new Error("a look-alike"), { code: "40001", severity: "ERROR" }), true) as CoordinatorError).code).toBe("COMMIT_UNCERTAIN"); // not built by the driver: not an answer
    expect((classify(new Error("Connection terminated unexpectedly"), true) as CoordinatorError).code).toBe("COMMIT_UNCERTAIN");
    // before COMMIT, a transport error is passed through as it is
    const raw = Object.assign(new Error("transport"), { code: "EPIPE" });
    expect(classify(raw, false)).toBe(raw);
  });

  it("a NON-database failure after a write (a bug in the caller's own code path) rolls the whole transaction back: nothing is committed", async () => {
    const run = `l${++n}`;
    await awaitingRun(h, run);
    const flaky = h.newStore((pool, family) => family !== "reviewer" ? pool : new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return async (...a: any[]) => { const res = await (ct.query as any)(...a); if (/record_decision/.test(String(typeof a[0] === "string" ? a[0] : a[0]?.text))) throw new Error("bug after the write"); return res; }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool);
    await expect(flaky.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).rejects.toThrow(/bug after the write/);
    expect(await h.store.listDecisions(run)).toHaveLength(0);
    expect((await h.store.getRun(run))?.version).toBe(1);
  });

  it("a second retry after convergence changes nothing (idempotent to the end)", async () => {
    const run = `l${++n}`;
    await awaitingRun(h, run);
    for (let i = 0; i < 3; i++) await h.store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" });
    expect(await h.store.listDecisions(run)).toHaveLength(1);
    expect((await h.store.getRun(run))?.version).toBe(2);
    void newClaimToken;
  });
});
