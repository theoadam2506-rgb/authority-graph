/**
 * A connection lost at every point of every write operation, including the COMMIT whose acknowledgement never arrives (the write IS durable but the caller does not know). After each
 * interruption: no open transaction is left, nothing partial is visible, the pool still works, and a RETRY converges to the one intended outcome (replay = true when the first attempt
 * did commit). The error classification is tested on its own with transport errors (EPIPE, ECONNRESET) that look like SQLSTATEs and are not. Skipped without a database; mandatory in CI.
 */
import { DatabaseError, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError, classify, newClaimToken, type CoordinatorPools } from "../../src/coordinator/index.js";
import { REQUESTER, TEST_DATABASE_URL, TestStore, approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, identity, sleep, type CoordinatorHarness } from "./harness.js";
import { trackPool } from "../storage/pgTestSchema.js";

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
            else if (phase === "after the timeouts are set" && /lock_timeout/.test(text)) await kill();
            else if (phase === "after the write" && lastWrite.test(text)) await kill();
          }
          return res;
        };
      },
    });
    return new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => wrap(await t.connect()); const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
  }
  /** A store whose pool of ONE role family is the dying pool and whose other families are plain. */
  const dyingStore = (family: keyof CoordinatorPools, phase: Phase, lastWrite: RegExp, fired: { at?: string }): TestStore => h.newStore((pool, f) => (f === family ? dyingPool(pool, phase, lastWrite, fired) : pool));

  async function expectClean(label: string): Promise<void> {
    const roles = Object.values(h.roles);
    let open = -1;
    for (let i = 0; i < 100 && open !== 0; i++) { // the server may need a moment to notice a dead socket: poll, up to 5 s
      open = (await h.owner.query("SELECT count(*)::int c FROM pg_stat_activity WHERE usename = ANY($1) AND state LIKE 'idle in transaction%'", [roles])).rows[0].c;
      if (open !== 0) await sleep(50);
    }
    expect({ openTransactions: open }, label).toEqual({ openTransactions: 0 });
    await Promise.all(Array.from({ length: 4 }, () => h.store.getRun("probe"))); // every pooled connection, and new ones, work
  }

  interface Ctx { run: string; w?: ReturnType<typeof identity>; epoch?: number; lease0?: number; event?: string }
  interface Op {
    name: string;
    family: keyof CoordinatorPools;
    lastWrite: RegExp;
    prepare(): Promise<Ctx>;
    call(store: TestStore, ctx: Ctx): Promise<{ replay: boolean }>;
    applied(ctx: Ctx): Promise<void>;
    untouched(ctx: Ctx): Promise<void>;
    /** `false` for an operation whose answer has no replay flag (a renewal). */
    replayFlag?: boolean;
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
    {
      name: "abortRun", family: "requester", lastWrite: /abort_run/,
      prepare: async () => { const run = `l${++n}`; await awaitingRun(h, run); return { run }; },
      call: async (s, { run }) => { const x = await s.abortRun({ runId: run, actor: REQUESTER, reason: "r" }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect(await h.store.getRun(run)).toMatchObject({ state: "ABORTED", version: 2 }); },
      untouched: async ({ run }) => { expect(await h.store.getRun(run)).toMatchObject({ state: "AWAITING_APPROVAL", version: 1 }); },
    },
    {
      name: "renewClaim", family: "worker", lastWrite: /renew_claim/, replayFlag: false,
      prepare: async () => { const run = `l${++n}`; await approvedRun(h, run); const w = identity(run, "w1"); const c = await h.store.claimRun({ ...w, leaseMs: 20_000 }); return { run, w, epoch: c.fencingEpoch, lease0: c.leaseExpiresAt.getTime() }; },
      call: async (s, { w, epoch }) => { await s.renewClaim({ ...w!, fencingEpoch: epoch!, leaseMs: 900_000 }); return { replay: false }; },
      applied: async ({ run, lease0 }) => { expect((await h.store.getClaim(run))!.leaseExpiresAt.getTime()).toBeGreaterThan(lease0! + 60_000); },
      untouched: async ({ run, lease0 }) => { expect((await h.store.getClaim(run))!.leaseExpiresAt.getTime()).toBe(lease0); },
    },
    {
      name: "releaseClaim", family: "worker", lastWrite: /release_claim/,
      prepare: async () => { const run = `l${++n}`; await approvedRun(h, run); const w = identity(run, "w1"); const c = await h.store.claimRun({ ...w, leaseMs: 60_000 }); return { run, w, epoch: c.fencingEpoch }; },
      call: async (s, { w, epoch }) => { const x = await s.releaseClaim({ ...w!, fencingEpoch: epoch! }); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getClaim(run))?.released).toBe(true); },
      untouched: async ({ run }) => { expect((await h.store.getClaim(run))?.released).toBe(false); },
    },
    {
      name: "markOutboxDispatched", family: "dispatcher", lastWrite: /outbox_mark_dispatched/,
      prepare: async () => { const run = `l${++n}`; await awaitingRun(h, run); await h.store.recordDecision({ runId: run, decisionId: "no", kind: "REJECT", reviewerId: "carol" }); const ev = (await h.store.getOutbox(run))!.eventId; await h.store.recordOutboxAttempt(ev); return { run, event: ev }; },
      call: async (s, { event }) => { const x = await s.markOutboxDispatched(event!); return { replay: x.replay }; },
      applied: async ({ run }) => { expect((await h.store.getOutbox(run))?.status).toBe("DISPATCHED"); },
      untouched: async ({ run }) => { expect((await h.store.getOutbox(run))?.status).toBe("PENDING"); },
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
        if (op.replayFlag !== false) expect(again.replay, `${label}: replay`).toBe(DURABLE.includes(phase));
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
    // before COMMIT, nothing was committed: a transport error and a connection-class server error are a TYPED, retryable "not committed" answer (never a raw driver error); a plain bug passes through unchanged
    const raw = Object.assign(new Error("transport"), { code: "EPIPE" });
    const typed = classify(raw, false) as CoordinatorError;
    expect(typed.code).toBe("CONNECTION_LOST");
    expect(typed.cause).toBe(raw);
    expect((classify(Object.assign(new DatabaseError("terminating connection due to administrator command", 0, "error"), { code: "57P01", severity: "FATAL" }), false) as CoordinatorError).code).toBe("CONNECTION_LOST");
    expect((classify(new Error("Client has encountered a connection error and is not queryable"), false) as CoordinatorError).code, "a client that died while idle").toBe("CONNECTION_LOST");
    for (const code of ["57P05", "25P03", "XX000"]) expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code, severity: "FATAL" }), false) as CoordinatorError).code, `FATAL ${code} before COMMIT: nothing was committed`).toBe("CONNECTION_LOST");
    const bug = new TypeError("a bug of the caller");
    expect(classify(bug, false)).toBe(bug);
    // D4: FATAL and PANIC after COMMIT was sent say nothing about durability, whatever their SQLSTATE; the same SQLSTATE at severity ERROR is a definite answer
    for (const [code, severity] of [["58030", "PANIC"], ["53100", "PANIC"], ["XX000", "FATAL"], ["25P03", "FATAL"], ["57P05", "FATAL"]] as const) {
      expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code, severity }), true) as CoordinatorError).code, `${severity} ${code}`).toBe("COMMIT_UNCERTAIN");
    }
    expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code: "23505", severity: "ERROR" }), true) as CoordinatorError).code).toBe("STORAGE_REJECTED");
    // LOCALIZATION: the driver reports the severity TRANSLATED (lc_messages); the decision must not depend on it. Whatever the label says, the SQLSTATE decides.
    const localized = ["PANIK", "ПАНИКА", "ВАЖНО", "FATALE", "致命错误", "ERREUR", "FEHLER", "", "weird label"];
    for (const severity of localized) {
      for (const code of ["58030", "53100", "XX000", "25P03", "57P05", "53300", "08006", "57P01"]) {
        expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code, severity }), true) as CoordinatorError).code, `[${severity}] ${code} after COMMIT`).toBe("COMMIT_UNCERTAIN");
      }
      for (const code of ["23505", "40001", "40P01", "P0001", "22003", "42501", "0A000", "55P03", "57014"]) {
        expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code, severity }), true) as CoordinatorError).code, `[${severity}] ${code} after COMMIT is a definite answer`).not.toBe("COMMIT_UNCERTAIN");
      }
      expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code: "CR001", severity, detail: "CLAIM_EXPIRED" }), true) as CoordinatorError).code, `[${severity}] CR001`).toBe("CLAIM_EXPIRED");
      for (const code of ["58030", "XX000", "25P03", "57P05", "53100", "08006", "08003", "57P01", "57P02", "57P03"]) {
        expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code, severity }), false) as CoordinatorError).code, `[${severity}] ${code} before COMMIT: the session ended, nothing was committed`).toBe("CONNECTION_LOST");
      }
      expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code: "23505", severity }), false) as CoordinatorError).code).toBe("STORAGE_REJECTED");
    }
    // defence in depth: an English FATAL or PANIC label is an ADDITIONAL signal, so even a SQLSTATE that is normally definite is not taken for an answer about durability when the server says the session or the server ended
    for (const severity of ["FATAL", "PANIC"]) for (const code of ["40001", "23505", "P0001", "55P03"]) {
      expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code, severity }), true) as CoordinatorError).code, `${severity} ${code} after COMMIT`).toBe("COMMIT_UNCERTAIN");
    }
    // a SQLSTATE that is in no list is never taken for a definite answer after COMMIT
    expect((classify(Object.assign(new DatabaseError("x", 0, "error"), { code: "99999", severity: "ERROR" }), true) as CoordinatorError).code).toBe("COMMIT_UNCERTAIN");
  });

  it("a NON-database failure after a write (a bug in the caller's own code path) rolls the whole transaction back: nothing is committed", async () => {
    const run = `l${++n}`;
    await awaitingRun(h, run);
    const flaky = h.newStore((pool, family) => family !== "reviewer" ? pool : new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return async (...a: any[]) => { const res = await (ct.query as any)(...a); if (/record_decision/.test(String(typeof a[0] === "string" ? a[0] : a[0]?.text))) throw new Error("bug after the write"); return res; }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool);
    await expect(flaky.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).rejects.toThrow(/bug after the write/);
    expect(await h.store.listDecisions(run)).toHaveLength(0);
    expect((await h.store.getRun(run))?.version).toBe(1);
  });

  it("a client whose connection died is DISCARDED, never reused: the very store that suffered the fault serves the next call (kills a pooled-connection reuse of a poisoned client)", async () => {
    const fired: { at?: string } = {};
    const run = `l${++n}`;
    await awaitingRun(h, run);
    const dying = dyingStore("reviewer", "after the write", /record_decision/, fired);
    await expect(dying.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).rejects.toBeDefined();
    expect(fired.at).toBeDefined();
    // the fault only fires once: the SAME store, with the SAME pool, must now work — which needs the broken client to have been removed from the pool
    expect(await dying.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ applied: true, replay: false });
    expect(await dying.recordDecision({ runId: run, decisionId: "d2", kind: "REVOKE", reviewerId: "alice" })).toMatchObject({ applied: true });
  });

  it("a client whose ROLLBACK itself fails is destroyed, not returned to the pool (even when the driver never reported the connection as broken)", async () => {
    const released: unknown[] = [];
    const spy = (pool: Pool): Pool => new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); const orig = c.release.bind(c); (c as any).release = (e?: unknown) => { released.push(e); return orig(e as never); }; return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return (...a: any[]) => { if (String(typeof a[0] === "string" ? a[0] : a[0]?.text) === "ROLLBACK") return Promise.reject(new Error("rollback failed")); return (ct.query as any)(...a); }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
    const store = h.newStore((pool, family) => (family === "reviewer" ? spy(pool) : pool));
    await expect(store.recordDecision({ runId: "no-such-run", decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    expect(released, "the unusable client was released with an error (destroyed)").toEqual([true]);
  });

  it("every transaction applies the exact server-side limits and discards temporary objects first, and leaves no listener on the client", async () => {
    const seen: string[] = [];
    let listenersAfter = -1;
    const spy = (pool: Pool): Pool => new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); const base = c.listenerCount("error"); const orig = c.release.bind(c); (c as any).release = (e?: unknown) => { listenersAfter = c.listenerCount("error") - base; return orig(e as never); }; return new Proxy(c, { get(ct, cp, cr) { if (cp === "query") return (...a: any[]) => { const text = String(typeof a[0] === "string" ? a[0] : a[0]?.text); if (/lock_timeout/.test(text)) seen.push(text); return (ct.query as any)(...a); }; const v = Reflect.get(ct, cp, cr); return typeof v === "function" ? v.bind(ct) : v; } }); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as Pool;
    const store = h.newStore((pool, family) => (family === "requester" ? spy(pool) : pool));
    await store.createRun({ runId: `l${++n}`, requestedBy: REQUESTER });
    expect(seen).toEqual(["DISCARD TEMP; SET LOCAL lock_timeout = 5000; SET LOCAL statement_timeout = 15000; SET LOCAL idle_in_transaction_session_timeout = 30000; SELECT pg_catalog.set_config('synchronous_commit', CASE WHEN pg_catalog.current_setting('synchronous_commit') = 'remote_apply' THEN 'remote_apply' ELSE 'on' END, true) AS sc"]);
    expect(listenersAfter, "the error listener that watches the client is removed when the call ends").toBe(0);
  });

  it("a half-open connection (the answer to COMMIT is black-holed by the network): the call fails at its client deadline with COMMIT_UNCERTAIN, the connection is destroyed, and the retry converges", async () => {
    const { createServer, connect } = await import("node:net");
    const target = new URL(TEST_DATABASE_URL);
    let blackhole = false;
    const proxy = createServer((client) => {
      const upstream = connect({ host: target.hostname, port: Number(target.port || 5432) });
      client.on("data", (d) => upstream.write(d));
      upstream.on("data", (d) => { if (!blackhole) client.write(d); });
      client.on("close", () => upstream.destroy()); upstream.on("close", () => client.destroy());
      client.on("error", () => undefined); upstream.on("error", () => undefined);
      client.on("data", (d) => { if (d.includes(Buffer.from("COMMIT\0"))) blackhole = true; }); // from the moment COMMIT is sent, nothing comes back
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const port = (proxy.address() as { port: number }).port;
    const run = `l${++n}`;
    await awaitingRun(h, run);
    try {
      const u = new URL(h.urlFor(h.roles.reviewer)); u.hostname = "127.0.0.1"; u.port = String(port);
      const viaProxy = trackPool(new Pool({ connectionString: u.toString(), max: 1 }));
      const store = new TestStore({ ...h.pools, reviewer: viaProxy }, { schema: h.schema, timeouts: { callTimeoutMs: 1_500 } });
      const t0 = Date.now();
      const err = await store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }).catch((e: unknown) => e);
      expect((err as CoordinatorError).code).toBe("COMMIT_UNCERTAIN");
      expect(Date.now() - t0).toBeLessThan(6_000);
      expect(await h.store.getRun(run), "the COMMIT really was durable").toMatchObject({ state: "APPROVED" });
      expect(await h.store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ replay: true, applied: true });
      blackhole = false;
      // a call whose own statement is black-holed BEFORE commit is CLIENT_TIMEOUT: nothing was committed
      const run2 = `l${++n}`;
      await awaitingRun(h, run2);
      const stuck = createServer((client) => { client.on("data", () => undefined); client.on("error", () => undefined); });
      await new Promise<void>((resolve) => stuck.listen(0, "127.0.0.1", resolve));
      const u2 = new URL(h.urlFor(h.roles.reviewer)); u2.hostname = "127.0.0.1"; u2.port = String((stuck.address() as { port: number }).port);
      const dead = trackPool(new Pool({ connectionString: u2.toString(), max: 1, connectionTimeoutMillis: 3_000 }));
      const store2 = new TestStore({ ...h.pools, reviewer: dead }, { schema: h.schema, timeouts: { callTimeoutMs: 1_000 } });
      const err2 = await store2.recordDecision({ runId: run2, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }).catch((e: unknown) => e);
      expect(err2).toBeDefined();
      expect((await h.store.getRun(run2))?.state).toBe("AWAITING_APPROVAL");
      await dead.end().catch(() => undefined);
      stuck.close();
    } finally { proxy.close(); }
  }, 60_000);

  it("a second retry after convergence changes nothing (idempotent to the end)", async () => {
    const run = `l${++n}`;
    await awaitingRun(h, run);
    for (let i = 0; i < 3; i++) await h.store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" });
    expect(await h.store.listDecisions(run)).toHaveLength(1);
    expect((await h.store.getRun(run))?.version).toBe(2);
    void newClaimToken;
  });
});
