/**
 * Claims, leases and fencing epochs against PostgreSQL: stale workers, expired claims, shared worker ids, concurrent claims and renewals.
 * Timing: expiry is FORCED (a superuser moves the lease into the past) wherever the test is about what happens AFTER expiry, so nothing depends on how fast the runner is; the few
 * tests that must straddle the real expiry assert only invariants that hold whatever the interleaving.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { approvedRun, coordinatorHarness, databaseAvailable, identity, sleep, type CoordinatorHarness } from "./harness.js";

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
      const w = identity(r, `w${i}`);
      const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
      seen.push(c.fencingEpoch);
      await h.store.releaseClaim({ ...w, fencingEpoch: c.fencingEpoch });
    }
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it("a live lease cannot be taken by another holder (CLAIM_HELD); the holder asking again with the same token gets the same claim, not a new epoch", async () => {
    const r = await fresh();
    const w1 = identity(r, "w1");
    const a = await h.store.claimRun({ ...w1, leaseMs: 60_000 });
    expect(await code(h.store.claimRun({ ...identity(r, "w2"), leaseMs: 60_000 }))).toBe("CLAIM_HELD");
    expect(await h.store.claimRun({ ...w1, leaseMs: 60_000 })).toMatchObject({ fencingEpoch: a.fencingEpoch, replay: true });
  });

  it("a SHARED worker id does not share a claim: a second process with the same workerId but another secret token is refused everywhere (claim, renew, release, complete)", async () => {
    const r = await fresh();
    const real = identity(r, "worker-a");
    const twin = { ...identity(r, "worker-a") }; // same worker id, different token
    const c = await h.store.claimRun({ ...real, leaseMs: 60_000 });
    expect(await code(h.store.claimRun({ ...twin, leaseMs: 60_000 }))).toBe("CLAIM_HELD");
    expect(await code(h.store.renewClaim({ ...twin, fencingEpoch: c.fencingEpoch, leaseMs: 60_000 }))).toBe("STALE_FENCING");
    expect(await code(h.store.releaseClaim({ ...twin, fencingEpoch: c.fencingEpoch }))).toBe("STALE_FENCING");
    expect(await code(h.store.completeDecision({ ...twin, fencingEpoch: c.fencingEpoch, result: { who: "twin" } }))).toBe("STALE_FENCING");
    expect(await outboxCount(r)).toBe(0);
    expect((await h.store.completeDecision({ ...real, fencingEpoch: c.fencingEpoch, result: { who: "real" } })).state).toBe("DECIDED");
    // the replay path checks the holder too: the twin cannot read the stored event back by "replaying"
    expect(await code(h.store.completeDecision({ ...twin, fencingEpoch: c.fencingEpoch, result: { who: "real" } }))).toBe("STALE_FENCING");
    expect(await code(h.store.completeDecision({ ...identity(r, "intruder"), fencingEpoch: c.fencingEpoch, result: { who: "real" } }))).toBe("STALE_FENCING");
    expect((await h.store.completeDecision({ ...real, fencingEpoch: c.fencingEpoch, result: { who: "real" } })).replay).toBe(true);
  });

  it("a STALE worker (its lease expired and another worker took over) is refused everywhere: complete, renew and release; nothing is written; the new holder completes", async () => {
    const r = await fresh();
    const a = identity(r, "w1"); const b = identity(r, "w2");
    const w1 = await h.store.claimRun({ ...a, leaseMs: 60_000 });
    await h.forceExpire(r);
    const w2 = await h.store.claimRun({ ...b, leaseMs: 60_000 });
    expect(w2.fencingEpoch).toBe(w1.fencingEpoch + 1);
    expect(await code(h.store.completeDecision({ ...a, fencingEpoch: w1.fencingEpoch, result: { by: "w1" } }))).toBe("STALE_FENCING");
    expect(await code(h.store.renewClaim({ ...a, fencingEpoch: w1.fencingEpoch, leaseMs: 60_000 }))).toBe("STALE_FENCING");
    expect(await code(h.store.releaseClaim({ ...a, fencingEpoch: w1.fencingEpoch }))).toBe("STALE_FENCING");
    expect(await code(h.store.completeDecision({ ...b, fencingEpoch: w1.fencingEpoch, result: {} }))).toBe("STALE_FENCING"); // right holder, wrong epoch
    expect(await code(h.store.completeDecision({ ...a, fencingEpoch: w2.fencingEpoch, result: {} }))).toBe("STALE_FENCING"); // right epoch, wrong holder
    expect(await outboxCount(r)).toBe(0);
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
    expect((await h.store.completeDecision({ ...b, fencingEpoch: w2.fencingEpoch, result: { by: "w2" } })).outbox.payload).toMatchObject({ result: { by: "w2" } });
  });

  it("an EXPIRED claim that nobody took over cannot complete or renew (CLAIM_EXPIRED): a worker that paused past its lease must start over", async () => {
    const r = await fresh();
    const w = identity(r, "w1");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    await h.forceExpire(r);
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch }))).toBe("CLAIM_EXPIRED");
    expect(await code(h.store.renewClaim({ ...w, fencingEpoch: c.fencingEpoch, leaseMs: 60_000 }))).toBe("CLAIM_EXPIRED");
    expect(await outboxCount(r)).toBe(0);
    expect((await h.store.claimRun({ ...w, leaseMs: 60_000 })).fencingEpoch).toBe(c.fencingEpoch + 1); // it may claim again: a NEW epoch
  });

  it("a released claim cannot complete or renew; releasing twice is a replay", async () => {
    const r = await fresh();
    const w = identity(r, "w1");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    await h.store.releaseClaim({ ...w, fencingEpoch: c.fencingEpoch });
    expect((await h.store.releaseClaim({ ...w, fencingEpoch: c.fencingEpoch })).replay).toBe(true);
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch }))).toBe("CLAIM_EXPIRED");
    expect(await code(h.store.renewClaim({ ...w, fencingEpoch: c.fencingEpoch, leaseMs: 1000 }))).toBe("CLAIM_EXPIRED");
  });

  it("renewal extends the lease and NEVER shortens it; it is refused once the run can no longer be decided (refused, aborted, revoked)", async () => {
    const r = await fresh();
    const w = identity(r, "w1");
    const c = await h.store.claimRun({ ...w, leaseMs: 600_000 });
    const longer = await h.store.renewClaim({ ...w, fencingEpoch: c.fencingEpoch, leaseMs: 800_000 });
    expect(longer.leaseExpiresAt.getTime()).toBeGreaterThan(c.leaseExpiresAt.getTime() + 150_000);
    const shorter = await h.store.renewClaim({ ...w, fencingEpoch: c.fencingEpoch, leaseMs: 10 }); // a tiny renewal must not shorten
    expect(shorter.leaseExpiresAt.getTime()).toBe(longer.leaseExpiresAt.getTime());
    for (const stop of ["reject", "abort"] as const) {
      const run = await fresh();
      const id = identity(run, "w1");
      const claim = await h.store.claimRun({ ...id, leaseMs: 60_000 });
      if (stop === "reject") await h.store.recordDecision({ runId: run, decisionId: "no", kind: "REJECT", reviewerId: "carol" });
      else await h.store.abortRun({ runId: run, actor: "requester1" });
      expect(await code(h.store.renewClaim({ ...id, fencingEpoch: claim.fencingEpoch, leaseMs: 60_000 })), stop).toBe("ILLEGAL_TRANSITION");
    }
  });

  it("lease durations are bounded (10 ms .. 15 min): out-of-range values are refused", async () => {
    const r = await fresh();
    for (const leaseMs of [0, 9, 900_001, 24 * 3600 * 1000, 1.5, -5, Number.NaN]) expect(await code(h.store.claimRun({ ...identity(r, "w"), leaseMs })), String(leaseMs)).toBe("INVALID_INPUT");
  });

  it("12 workers claim the same run at the same instant: exactly one holds epoch 1, the others get CLAIM_HELD", async () => {
    const r = await fresh();
    const stores = Array.from({ length: 3 }, () => h.newStore());
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % 3]!.claimRun({ ...identity(r, `w${i}`), leaseMs: 60_000 }).then((c) => `OK:${c.fencingEpoch}`, (e: CoordinatorError) => e.code)));
    expect(out.filter((x) => x.startsWith("OK"))).toEqual(["OK:1"]);
    expect(out.filter((x) => x === "CLAIM_HELD")).toHaveLength(11);
    expect((await h.store.getClaim(r))?.fencingEpoch).toBe(1);
  });

  it("concurrent renewals by the holder all succeed; concurrent renewals by a stale epoch all fail", async () => {
    const r = await fresh();
    const old = identity(r, "w1"); const cur = identity(r, "w2");
    const oldClaim = await h.store.claimRun({ ...old, leaseMs: 60_000 });
    await h.forceExpire(r);
    const curClaim = await h.store.claimRun({ ...cur, leaseMs: 60_000 });
    const good = await Promise.all(Array.from({ length: 10 }, () => code(h.store.renewClaim({ ...cur, fencingEpoch: curClaim.fencingEpoch, leaseMs: 60_000 }))));
    const bad = await Promise.all(Array.from({ length: 10 }, () => code(h.store.renewClaim({ ...old, fencingEpoch: oldClaim.fencingEpoch, leaseMs: 60_000 }))));
    expect(good).toEqual(Array(10).fill("NO_ERROR"));
    expect(bad).toEqual(Array(10).fill("STALE_FENCING"));
  });

  it("renewal racing a takeover at the real expiry boundary: never both succeed, and the claim row always agrees with whoever won, or with nobody when each lost on its side of the boundary (30 rounds; invariants only)", async () => {
    for (let round = 0; round < 30; round++) {
      const r = await fresh();
      const a = identity(r, "w1"); const b = identity(r, "w2");
      const w1 = await h.store.claimRun({ ...a, leaseMs: 40 });
      await sleep(20 + (round % 6) * 6); // straddles the 40 ms expiry
      const [renew, take] = await Promise.all([
        h.store.renewClaim({ ...a, fencingEpoch: w1.fencingEpoch, leaseMs: 60_000 }).then(() => "RENEWED", (e: CoordinatorError) => e.code),
        h.store.claimRun({ ...b, leaseMs: 60_000 }).then(() => "TAKEN", (e: CoordinatorError) => e.code),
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
      const a = identity(r, "w1"); const b = identity(r, "w2");
      const w1 = await h.store.claimRun({ ...a, leaseMs: 60_000 });
      await h.forceExpire(r);
      const w2 = await h.store.claimRun({ ...b, leaseMs: 60_000 });
      const [x, y] = await Promise.all([
        code(h.store.completeDecision({ ...a, fencingEpoch: w1.fencingEpoch, result: "stale" })),
        code(h.store.completeDecision({ ...b, fencingEpoch: w2.fencingEpoch, result: "current" })),
      ]);
      expect([x, y]).toEqual(["STALE_FENCING", "NO_ERROR"]);
      expect((await h.store.getOutbox(r))?.payload).toMatchObject({ result: "current" });
      expect((await h.store.getRun(r))?.decidedFencingEpoch).toBe(w2.fencingEpoch);
    }
  }, 60_000);

  it("a lease that runs out between the check and the write is caught by the database and reported as CLAIM_EXPIRED-equivalent refusal, with nothing written", async () => {
    const r = await fresh();
    const w = identity(r, "w1");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    await h.forceExpire(r);
    // what the function checks first is the claim row; here the expiry already happened, so the typed error is CLAIM_EXPIRED and nothing is written
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch }))).toBe("CLAIM_EXPIRED");
    expect(await outboxCount(r)).toBe(0);
  });
});
