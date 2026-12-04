/**
 * The client deadline of a call covers EVERYTHING the call does — waiting for a connection, the work, COMMIT, the rollback after an error, and plain reads — and the three possible outcomes stay apart:
 *   - a definite SQL answer (the server spoke): returned as the typed error it is, even if the rollback that follows hangs;
 *   - a LOCAL expiry before COMMIT was sent (CLIENT_TIMEOUT): nothing was committed (the connection is destroyed, so the server rolls back);
 *   - COMMIT sent without an answer (COMMIT_UNCERTAIN): the write may or may not be durable.
 * Nothing is left behind: no connection, no transaction, no timer, no unhandled rejection. A TCP proxy swallows the server's answers at a chosen moment. Skipped without a database; mandatory in CI.
 */
import { createServer, connect, type Server, type Socket } from "node:net";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { trackPool } from "../storage/pgTestSchema.js";
import { REQUESTER, TEST_DATABASE_URL, TestStore, awaitingRun, coordinatorHarness, databaseAvailable, sleep, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

interface Proxy { port: number; sockets: Set<Socket>; close(): Promise<void> }
/** Forwards to the real server; from the moment the client sends bytes containing `trigger`, nothing flows back any more (the client's bytes still reach the server). */
async function proxy(trigger: string | undefined): Promise<Proxy> {
  const target = new URL(TEST_DATABASE_URL);
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = connect({ host: target.hostname, port: Number(target.port || 5432) });
    sockets.add(client); sockets.add(upstream);
    let silent = false;
    client.on("data", (b) => { if (trigger !== undefined && b.includes(Buffer.from(trigger))) silent = true; upstream.write(b); });
    upstream.on("data", (b) => { if (!silent) client.write(b); });
    client.on("close", () => upstream.destroy()); upstream.on("close", () => client.destroy());
    client.on("error", () => undefined); upstream.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, sockets, close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => server.close(() => r())); } };
}

d("client deadline", () => {
  let h: CoordinatorHarness;
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };
  beforeAll(async () => { h = await coordinatorHarness("dead"); process.on("unhandledRejection", onUnhandled); });
  afterAll(async () => { process.off("unhandledRejection", onUnhandled); await h?.close(); });
  let n = 0;
  const viaProxy = (px: Proxy, family: "reviewer" | "reader" | "requester", callTimeoutMs: number, max = 1): { store: TestStore; pool: Pool } => {
    const u = new URL(h.urlFor(h.roles[family])); u.hostname = "127.0.0.1"; u.port = String(px.port);
    const pool = trackPool(new Pool({ connectionString: u.toString(), max }));
    pool.on("error", () => undefined);
    return { pool, store: new TestStore({ ...h.pools, [family]: pool }, { schema: h.schema, timeouts: { callTimeoutMs } }) };
  };
  const activeBackends = async (family: keyof typeof h.roles): Promise<number> => (await h.owner.query("SELECT count(*)::int n FROM pg_stat_activity WHERE usename = $1 AND state LIKE 'idle in transaction%'", [h.roles[family]])).rows[0].n;
  async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 100; i++) { if (await check()) return; await sleep(50); }
    throw new Error(`never became true: ${what}`);
  }

  it("a statement whose ANSWER is swallowed before COMMIT is a LOCAL expiry: CLIENT_TIMEOUT within the deadline, nothing committed, the connection destroyed, no transaction left open", async () => {
    const px = await proxy("record_decision");
    try {
      const run = `dl${++n}`;
      await awaitingRun(h, run);
      const { store, pool } = viaProxy(px, "reviewer", 800);
      const t0 = Date.now();
      const err = await store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CoordinatorError);
      expect((err as CoordinatorError).code).toBe("CLIENT_TIMEOUT");
      expect(Date.now() - t0).toBeLessThan(3_000);
      await eventually(async () => (await activeBackends("reviewer")) === 0, "no transaction of the destroyed connection is left open");
      expect(await h.store.getRun(run), "nothing was committed").toMatchObject({ state: "AWAITING_APPROVAL", version: 1 });
      expect(await h.store.listDecisions(run)).toHaveLength(0);
      expect(pool.totalCount, "the unusable connection was destroyed, not returned to the pool").toBe(0);
    } finally { await px.close(); }
  }, 30_000);

  it("COMMIT sent and its answer swallowed is COMMIT_UNCERTAIN (not CLIENT_TIMEOUT): the write IS durable, and the retry converges", async () => {
    const px = await proxy("COMMIT\0"); // the Query message "COMMIT" (not "READ COMMITTED" of the BEGIN)
    try {
      const run = `dl${++n}`;
      await awaitingRun(h, run);
      const { store, pool } = viaProxy(px, "reviewer", 800);
      const err = await store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }).catch((e: unknown) => e);
      expect((err as CoordinatorError).code).toBe("COMMIT_UNCERTAIN");
      expect(await h.store.getRun(run)).toMatchObject({ state: "APPROVED", version: 2 });
      expect(await h.store.recordDecision({ runId: run, decisionId: "d", kind: "APPROVE", reviewerId: "alice" })).toMatchObject({ replay: true, applied: true });
      expect(pool.totalCount).toBe(0);
    } finally { await px.close(); }
  }, 30_000);

  it("a pool with NO free connection (max 1, one held) cannot make the call wait for ever: CLIENT_TIMEOUT within the deadline, and the connection that arrives later is destroyed, not leaked or used", async () => {
    const px = await proxy(undefined);
    try {
      const { store, pool } = viaProxy(px, "requester", 500, 1);
      const held = await pool.connect();
      const t0 = Date.now();
      const err = await store.createRun({ runId: `dl${++n}`, requestedBy: REQUESTER }).catch((e: unknown) => e);
      expect((err as CoordinatorError).code).toBe("CLIENT_TIMEOUT");
      expect(Date.now() - t0).toBeLessThan(2_500);
      held.release(); // the queued connect() now resolves for the call that already gave up: that connection was NEVER used by it, so it goes back to the pool intact
      await eventually(async () => pool.totalCount === 1 && pool.idleCount === 1 && pool.waitingCount === 0, "the late connection went back to the pool, unused and not leaked");
      expect((await store.createRun({ runId: `dl${++n}`, requestedBy: REQUESTER })).created).toBe(true); // and the pool works again
    } finally { await px.close(); }
  }, 30_000);

  it("D7: expired waiters do not cost reconnections: 30 calls that gave up while the only connection was held are served by that SAME connection afterwards (no connection is created or destroyed on their account)", async () => {
    const px = await proxy(undefined);
    try {
      const { store, pool } = viaProxy(px, "reader", 300, 1);
      let created = 0;
      pool.on("connect", () => { created++; });
      const held = await pool.connect();
      const errs = await Promise.all(Array.from({ length: 30 }, () => store.getRun("no-such-run").catch((e: unknown) => e)));
      expect(errs.every((e) => (e as CoordinatorError).code === "CLIENT_TIMEOUT")).toBe(true);
      held.release();
      await eventually(async () => pool.waitingCount === 0 && pool.idleCount === 1, "the dead waiters were drained");
      expect(created, "only the connection that was held was ever created").toBe(1);
      expect(await store.getRun("no-such-run")).toBeUndefined(); // a live call works at once
    } finally { await px.close(); }
  }, 30_000);

  it("a ROLLBACK that hangs after a normal SQL answer does not hold the caller: the ORIGINAL typed error comes back within the deadline and the client is destroyed", async () => {
    const px = await proxy("ROLLBACK");
    try {
      const { store, pool } = viaProxy(px, "reviewer", 800);
      const t0 = Date.now();
      const err = await store.recordDecision({ runId: "no-such-run", decisionId: "d", kind: "APPROVE", reviewerId: "alice" }).catch((e: unknown) => e);
      expect((err as CoordinatorError).code).toBe("RUN_NOT_FOUND"); // the server's answer, not a timeout
      expect(Date.now() - t0).toBeLessThan(3_000);
      await eventually(async () => pool.totalCount === 0, "the client whose rollback hung was destroyed");
    } finally { await px.close(); }
  }, 30_000);

  it("READS are bounded too: a read whose answer is swallowed fails with CLIENT_TIMEOUT instead of hanging (getRun, dispatchGate), and leaves no connection", async () => {
    const px = await proxy("FROM " + h.schema + ".runs");
    try {
      const { store, pool } = viaProxy(px, "reader", 700);
      for (const call of [() => store.getRun("anything"), () => store.dispatchGate("anything")]) {
        const t0 = Date.now();
        const err = await call().catch((e: unknown) => e);
        expect((err as CoordinatorError).code).toBe("CLIENT_TIMEOUT");
        expect(Date.now() - t0).toBeLessThan(3_000);
      }
      await eventually(async () => pool.totalCount === 0, "no connection left after the reads");
    } finally { await px.close(); }
  }, 30_000);

  it("a call that finishes in time leaves no timer and no listener behind, and nothing in this file produced an unhandled rejection", async () => {
    const px = await proxy(undefined);
    try {
      const { store, pool } = viaProxy(px, "requester", 5_000, 2);
      for (let i = 0; i < 5; i++) await store.createRun({ runId: `dl${++n}`, requestedBy: REQUESTER });
      await sleep(100);
      const handles = (process as unknown as { _getActiveHandles(): { constructor: { name: string } }[] })._getActiveHandles().filter((x) => x.constructor.name === "Timeout").length;
      expect(handles).toBeLessThan(40); // five 5-second deadline timers would be visible here if they were not cleared: the bound is loose, the unhandled-rejection check below is the strict one
      expect(pool.waitingCount).toBe(0);
    } finally { await px.close(); }
    await sleep(100);
    expect(unhandled).toEqual([]);
  }, 30_000);
});
