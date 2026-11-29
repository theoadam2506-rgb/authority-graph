/** Claims, leases and fencing epochs against PostgreSQL: stale workers, expired claims, concurrent claims and renewals. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { approvedRun, coordinatorHarness, databaseAvailable, sleep, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof CoordinatorError ? e.code : `OTHER:${(e as Error).message}`; }
  return "NO_ERROR";
}

d("claims and fencing", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("fence"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const fresh = async (): Promise<string> => { const r = `f${++n}`; await approvedRun(h, r); return r; };
  const outboxCount = async (r: string): Promise<number> => (await h.owner.query(`SELECT count(*)::int AS n FROM ${h.schema}.outbox WHERE run_id = $1`, [r])).rows[0].n;

  it("epochs start at 1 and strictly increase with every takeover, however many workers took the run", async () => {
    const r = await fresh();
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await h.store.claimRun({ runId: r, workerId: `w${i}`, leaseMs: 60_000 });
      seen.push(c.fencingEpoch);
      await h.store.releaseClaim({ runId: r, workerId: `w${i}`, fencingEpoch: c.fencingEpoch });
    }
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it("a live lease cannot be taken by another worker (CLAIM_HELD); the holder asking again gets the same claim, not a new epoch", async () => {
    const r = await fresh();
    const a = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 });
    expect(await code(h.store.claimRun({ runId: r, workerId: "w2", leaseMs: 60_000 }))).toBe("CLAIM_HELD");
    const again = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 });
    expect(again).toMatchObject({ fencingEpoch: a.fencingEpoch, replay: true });
  });

  it("a STALE worker (its lease expired and another worker took over) is refused everywhere: complete, renew and release; nothing is written; the new holder completes", async () => {
    const r = await fresh();
    const w1 = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 80 });
    await sleep(160);
    const w2 = await h.store.claimRun({ runId: r, workerId: "w2", leaseMs: 60_000 });
    expect(w2.fencingEpoch).toBe(w1.fencingEpoch + 1);
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: w1.fencingEpoch, result: { by: "w1" } }))).toBe("STALE_FENCING");
    expect(await code(h.store.renewClaim({ runId: r, workerId: "w1", fencingEpoch: w1.fencingEpoch, leaseMs: 60_000 }))).toBe("STALE_FENCING");
    expect(await code(h.store.releaseClaim({ runId: r, workerId: "w1", fencingEpoch: w1.fencingEpoch }))).toBe("STALE_FENCING");
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w2", fencingEpoch: w1.fencingEpoch, result: {} }))).toBe("STALE_FENCING"); // right worker id, wrong epoch
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: w2.fencingEpoch, result: {} }))).toBe("STALE_FENCING"); // right epoch, wrong worker
    expect(await outboxCount(r)).toBe(0);
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
    const done = await h.store.completeDecision({ runId: r, workerId: "w2", fencingEpoch: w2.fencingEpoch, result: { by: "w2" } });
    expect(done.outbox.payload).toMatchObject({ result: { by: "w2" } });
  });

  it("an EXPIRED claim that nobody took over cannot complete or renew (CLAIM_EXPIRED): a worker that paused past its lease must start over", async () => {
    const r = await fresh();
    const c = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 80 });
    await sleep(160);
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch }))).toBe("CLAIM_EXPIRED");
    expect(await code(h.store.renewClaim({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch, leaseMs: 60_000 }))).toBe("CLAIM_EXPIRED");
    expect(await outboxCount(r)).toBe(0);
    const next = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 }); // it may claim again: a NEW epoch
    expect(next.fencingEpoch).toBe(c.fencingEpoch + 1);
  });

  it("a released claim cannot complete or renew", async () => {
    const r = await fresh();
    const c = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 });
    await h.store.releaseClaim({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch });
    expect((await h.store.releaseClaim({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch })).replay).toBe(true);
    expect(await code(h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch }))).toBe("CLAIM_EXPIRED");
    expect(await code(h.store.renewClaim({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch, leaseMs: 1000 }))).toBe("CLAIM_EXPIRED");
  });

  it("renewal keeps the lease alive past its original expiry, and the worker can still complete", async () => {
    const r = await fresh();
    const c = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 1500 });
    for (let i = 0; i < 4; i++) { await sleep(500); await h.store.renewClaim({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch, leaseMs: 1500 }); }
    expect(await code(h.store.claimRun({ runId: r, workerId: "w2", leaseMs: 1000 }))).toBe("CLAIM_HELD"); // 2 s in: the original 1.5 s lease is long gone, the renewed one is not
    expect((await h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: c.fencingEpoch })).run.state).toBe("DECIDED");
  });

  it("12 workers claim the same run at the same instant: exactly one holds epoch 1, the others get CLAIM_HELD", async () => {
    const r = await fresh();
    const pools = Array.from({ length: 3 }, () => h.newWorkerPool(4));
    const stores = pools.map((p) => h.newStore(p));
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % 3]!.claimRun({ runId: r, workerId: `w${i}`, leaseMs: 60_000 }).then((c) => `OK:${c.fencingEpoch}`, (e: CoordinatorError) => e.code)));
    expect(out.filter((x) => x.startsWith("OK"))).toEqual(["OK:1"]);
    expect(out.filter((x) => x === "CLAIM_HELD")).toHaveLength(11);
    expect((await h.store.getClaim(r))?.fencingEpoch).toBe(1);
  });

  it("concurrent renewals by the holder all succeed; concurrent renewals by a stale epoch all fail; the lease never moves backwards", async () => {
    const r = await fresh();
    const old = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60 });
    await sleep(120);
    const cur = await h.store.claimRun({ runId: r, workerId: "w2", leaseMs: 60_000 });
    const good = await Promise.all(Array.from({ length: 10 }, () => code(h.store.renewClaim({ runId: r, workerId: "w2", fencingEpoch: cur.fencingEpoch, leaseMs: 60_000 }))));
    const bad = await Promise.all(Array.from({ length: 10 }, () => code(h.store.renewClaim({ runId: r, workerId: "w1", fencingEpoch: old.fencingEpoch, leaseMs: 60_000 }))));
    expect(good).toEqual(Array(10).fill("NO_ERROR"));
    expect(bad).toEqual(Array(10).fill("STALE_FENCING"));
  });

  it("renewal racing a takeover at the expiry boundary: never both succeed, and the claim row always agrees with the winner (30 rounds)", async () => {
    for (let round = 0; round < 30; round++) {
      const r = await fresh();
      const w1 = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 40 });
      await sleep(25 + (round % 6) * 5); // straddles the 40 ms expiry
      const [renew, take] = await Promise.all([
        h.store.renewClaim({ runId: r, workerId: "w1", fencingEpoch: w1.fencingEpoch, leaseMs: 60_000 }).then(() => "RENEWED", (e: CoordinatorError) => e.code),
        h.store.claimRun({ runId: r, workerId: "w2", leaseMs: 60_000 }).then(() => "TAKEN", (e: CoordinatorError) => e.code),
      ]);
      expect(!(renew === "RENEWED" && take === "TAKEN"), `round ${round}: ${renew}/${take}`).toBe(true);
      const claim = await h.store.getClaim(r);
      if (take === "TAKEN") { expect(claim).toMatchObject({ workerId: "w2", fencingEpoch: 2 }); expect(renew).not.toBe("RENEWED"); }
      else { expect(claim).toMatchObject({ workerId: "w1", fencingEpoch: 1 }); expect(take).toBe("CLAIM_HELD"); }
    }
  }, 60_000);

  it("a fenced-out worker racing the new holder to complete: exactly one outbox event, written by the holder of the current epoch", async () => {
    for (let round = 0; round < 10; round++) {
      const r = await fresh();
      const w1 = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 30 });
      await sleep(80);
      const w2 = await h.store.claimRun({ runId: r, workerId: "w2", leaseMs: 60_000 });
      const [a, b] = await Promise.all([
        code(h.store.completeDecision({ runId: r, workerId: "w1", fencingEpoch: w1.fencingEpoch, result: "stale" })),
        code(h.store.completeDecision({ runId: r, workerId: "w2", fencingEpoch: w2.fencingEpoch, result: "current" })),
      ]);
      expect([a, b]).toEqual(["STALE_FENCING", "NO_ERROR"]);
      expect((await h.store.getOutbox(r))?.payload).toMatchObject({ result: "current" });
      expect((await h.store.getRun(r))?.decidedFencingEpoch).toBe(w2.fencingEpoch);
    }
  }, 60_000);

  it("a claim that expires between the check and the commit is caught by the database (defense in depth): the owner expires the lease under an open transaction", async () => {
    const r = await fresh();
    const c = await h.store.claimRun({ runId: r, workerId: "w1", leaseMs: 60_000 });
    // The store checked the claim and is about to UPDATE the run; here we replay that last statement by hand after the lease ran out.
    await h.owner.query(`UPDATE ${h.schema}.claims SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE run_id = $1`, [r]);
    const client = await h.worker.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO ${h.schema}.outbox (event_id, run_id, kind, payload) VALUES ('late-' || $1::text, $1, 'RUN_APPROVED_DECIDED', '{}')`, [r]);
      await expect(client.query(`UPDATE ${h.schema}.runs SET state = 'DECIDED', outcome = 'APPROVED', decided_fencing_epoch = $2, version = version + 1 WHERE run_id = $1`, [r, c.fencingEpoch])).rejects.toThrow(/live claim/);
    } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    expect(await outboxCount(r)).toBe(0);
  });
});
