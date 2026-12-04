/**
 * Fencing and TRANSACTION ISOLATION. A worker that was fenced out (its claim released, then taken over) must never be able to decide, whatever the isolation level of the connection it uses. The store always
 * opens READ COMMITTED; a RAW connection with a role's credentials can open REPEATABLE READ or SERIALIZABLE and take its snapshot BEFORE the takeover (the exploit found by the cold review): the SQL
 * functions refuse any level other than READ COMMITTED (ISOLATION_LEVEL), and `complete_decision` locks the claim it relies on. Skipped without a database; mandatory in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { actionOf, approvedRun, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("fenced-out workers under every isolation level", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("isofence"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;

  /** The exploit, replayed: A takes its snapshot first; meanwhile A releases and B takes over; then A, inside its old snapshot, tries to decide. */
  async function staleDecide(level: "REPEATABLE READ" | "SERIALIZABLE" | "READ COMMITTED"): Promise<{ outcome: string; run: string; claim: { workerId: string; fencingEpoch: number } | undefined; state: string | undefined }> {
    const run = `if${++n}`;
    await approvedRun(h, run);
    const a = identity(run, "worker-a"); const b = identity(run, "worker-b");
    const ca = await h.store.claimRun({ ...a, leaseMs: 60_000 });
    const raw = await h.pools.worker.connect();
    try {
      await raw.query(`BEGIN ISOLATION LEVEL ${level}`);
      await raw.query("SELECT 1 FROM " + h.schema + ".runs LIMIT 1"); // the snapshot is taken here, BEFORE the takeover
      await h.store.releaseClaim({ ...a, fencingEpoch: ca.fencingEpoch });
      const cb = await h.store.claimRun({ ...b, leaseMs: 60_000 });
      expect(cb.fencingEpoch).toBe(ca.fencingEpoch + 1);
      const outcome = await raw.query(`SELECT * FROM ${h.schema}.complete_decision($1, $2, $3, $4, $5, '{}'::jsonb)`, [run, a.workerId, ca.fencingEpoch, a.claimToken, actionOf(run)]).then(async () => { await raw.query("COMMIT"); return "DECIDED"; }, (e: Error & { code?: string; detail?: string }) => `${e.code ?? "?"}:${e.detail ?? e.message}`);
      await raw.query("ROLLBACK").catch(() => undefined);
      const claim = await h.store.getClaim(run);
      return { outcome, run, claim: claim === undefined ? undefined : { workerId: claim.workerId, fencingEpoch: claim.fencingEpoch }, state: (await h.store.getRun(run))?.state };
    } finally { raw.release(); }
  }

  it("under REPEATABLE READ, the stale worker is REFUSED by the function (ISOLATION_LEVEL): it cannot decide, the run stays APPROVED for the new holder", async () => {
    const r = await staleDecide("REPEATABLE READ");
    expect(r.outcome).toBe("CR001:ISOLATION_LEVEL");
    expect(r.state).toBe("APPROVED");
    expect(r.claim).toMatchObject({ workerId: "worker-b", fencingEpoch: 2 });
    const b = await h.store.getRun(r.run);
    expect(b?.decidedFencingEpoch).toBeUndefined();
  });

  it("under SERIALIZABLE, the same", async () => {
    const r = await staleDecide("SERIALIZABLE");
    expect(r.outcome).toBe("CR001:ISOLATION_LEVEL");
    expect(r.state).toBe("APPROVED");
  });

  it("under READ COMMITTED the stale worker is refused by the fencing itself (STALE_FENCING)", async () => {
    const r = await staleDecide("READ COMMITTED");
    expect(r.outcome).toBe("CR001:STALE_FENCING");
    expect(r.state).toBe("APPROVED");
  });

  it("EVERY mutating function refuses a non-READ-COMMITTED transaction, before doing anything (a table of the whole API)", async () => {
    const S = h.schema;
    const run = `if${++n}`;
    await approvedRun(h, run);
    const calls: [keyof typeof h.pools, string][] = [
      ["requester", `SELECT * FROM ${S}.create_run('iso-x', 'requester1')`], ["requester", `SELECT * FROM ${S}.request_approval('${run}', 'requester1', 'ORDINARY', NULL, NULL, repeat('a', 64))`], ["requester", `SELECT * FROM ${S}.abort_run('${run}', 'requester1', NULL, NULL)`],
      ["reviewer", `SELECT * FROM ${S}.record_decision('${run}', 'd', 'APPROVE', 'bob', NULL, NULL)`],
      ["worker", `SELECT * FROM ${S}.claim_run('${run}', 'w', repeat('b', 43), 1000)`], ["worker", `SELECT * FROM ${S}.renew_claim('${run}', 'w', 1, repeat('b', 43), 1000)`], ["worker", `SELECT * FROM ${S}.release_claim('${run}', 'w', 1, repeat('b', 43))`], ["worker", `SELECT * FROM ${S}.complete_decision('${run}', 'w', 1, repeat('b', 43), 'a', '{}')`],
      ["dispatcher", `SELECT ${S}.outbox_record_attempt('coordinator:v1:x:RUN_REJECTED')`], ["dispatcher", `SELECT ${S}.outbox_mark_dispatched('coordinator:v1:x:RUN_REJECTED', 'dispatcher', NULL)`], ["dispatcher", `SELECT ${S}.outbox_cancel('coordinator:v1:x:RUN_REJECTED', 'dispatcher', 'abc')`], ["dispatcher", `SELECT ${S}.outbox_mark_uncertain('coordinator:v1:x:RUN_REJECTED', 'dispatcher', 'abc')`],
      ["operator", `SELECT ${S}.outbox_resolve_uncertain('coordinator:v1:x:RUN_REJECTED', 'DELIVERED', 'op', 'ten chars!!')`],
    ];
    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) for (const [family, sql] of calls) {
      const c = await h.pools[family].connect();
      try {
        await c.query(`BEGIN ISOLATION LEVEL ${level}`);
        const res = await c.query(sql).then(() => "ok", (e: Error & { detail?: string }) => e.detail ?? e.message);
        expect(res, `${family} @ ${level}: ${sql.slice(0, 60)}`).toBe("ISOLATION_LEVEL");
      } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    }
    expect((await h.store.getRun(run))?.state).toBe("APPROVED"); // nothing happened
  });

  it("the STORE is immune whatever the session default is: its transactions are explicitly READ COMMITTED (and a typed error says so if a raw caller forgot)", async () => {
    const run = `if${++n}`;
    await approvedRun(h, run);
    const w = identity(run, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    expect((await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch })).state).toBe("DECIDED");
    const raw = await h.pools.worker.connect();
    try {
      await raw.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const err = await raw.query(`SELECT * FROM ${h.schema}.claim_run('${run}', 'w', repeat('c', 43), 1000)`).catch((e: Error & { detail?: string }) => e);
      expect((err as { detail?: string }).detail).toBe("ISOLATION_LEVEL");
    } finally { await raw.query("ROLLBACK").catch(() => undefined); raw.release(); }
    expect(CoordinatorError).toBeDefined();
  });

  it("DEFENSE IN DEPTH — with the isolation check out of the picture, complete_decision still locks the claim it relies on: a decision waits for a concurrent release/takeover instead of racing it (FOR SHARE on the claim row)", async () => {
    const run = `if${++n}`;
    await approvedRun(h, run);
    const a = identity(run, "worker-a");
    const c = await h.store.claimRun({ ...a, leaseMs: 60_000 });
    const holder = await h.owner.connect(); // an administrator holds the claim row FOR UPDATE, as a concurrent takeover would
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM ${h.schema}.claims WHERE run_id = $1 FOR UPDATE`, [run]);
      let done = false;
      const deciding = h.store.completeDecision({ ...a, fencingEpoch: c.fencingEpoch }).finally(() => { done = true; });
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        waiting = ((await h.owner.query("SELECT 1 FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'", [h.roles.worker])).rowCount ?? 0) > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 25));
      }
      expect(waiting, "the decision waits for the claim row lock").toBe(true);
      expect(done).toBe(false);
      await holder.query("COMMIT");
      expect((await deciding).state).toBe("DECIDED");
    } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
  });
});
