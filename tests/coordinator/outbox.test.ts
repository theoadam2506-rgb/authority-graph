/** The outbox: atomic with the decision, deterministic event id, identical payload on replay, dispatcher bookkeeping, and what an event is NOT. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, digestOf, identity, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof CoordinatorError ? e.code : `OTHER:${(e as Error).message}`; }
  return "NO_ERROR";
}

d("outbox", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("outbox"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const claimed = async (sens: "ORDINARY" | "SENSITIVE" = "ORDINARY") => {
    const r = `o${++n}`;
    await approvedRun(h, r, sens);
    const w = identity(r, "w1");
    return { r, w, epoch: (await h.store.claimRun({ ...w, leaseMs: 60_000 })).fencingEpoch };
  };
  const count = async (r: string): Promise<number> => (await h.owner.query(`SELECT count(*)::int AS n FROM ${h.schema}.outbox WHERE run_id = $1`, [r])).rows[0].n;

  it("the decision and its event are one transition: the event id is deterministic and the payload is BUILT BY THE DATABASE (approvers from its own log, the host's result as opaque data)", async () => {
    const { r, w, epoch } = await claimed("SENSITIVE");
    const done = await h.store.completeDecision({ ...w, fencingEpoch: epoch, result: { po: "PO-1", amount: 12 } });
    expect(done.outbox).toMatchObject({ eventId: `coordinator:v1:${r}:RUN_APPROVED_DECIDED` });
    expect(done.outbox.payload).toEqual({ runId: r, outcome: "APPROVED", requiredApprovals: 2, actionDigest: digestOf(r), requestedBy: "requester1", fencingEpoch: epoch, approversAssurance: "HOST_ASSERTED", approvers: ["alice", "bob"], result: { po: "PO-1", amount: 12 } });
    expect(await h.store.getRun(r)).toMatchObject({ state: "DECIDED", outcome: "APPROVED", decidedFencingEpoch: epoch });
  });

  it("an event is NOT an authorization: its payload names no Authority ticket, capability or event, and `result` is whatever the worker sent", async () => {
    const { r, w, epoch } = await claimed();
    const done = await h.store.completeDecision({ ...w, fencingEpoch: epoch, result: { authorityTicket: "tkt_NOT_CHECKED_BY_ANYONE", authorized: true } });
    const payload = done.outbox.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["actionDigest", "approvers", "approversAssurance", "fencingEpoch", "outcome", "requestedBy", "requiredApprovals", "result", "runId"]); // a digest of the approved ACTION, the requester and the epoch — but no ticket, capability, subject or Authority event id
    expect(payload.result).toEqual({ authorityTicket: "tkt_NOT_CHECKED_BY_ANYONE", authorized: true }); // stored verbatim, believed by nobody
  });

  it("a replay (same holder, same epoch, same result) finds the SAME row: same seq, same payload, nothing added, replay = true", async () => {
    const { r, w, epoch } = await claimed();
    const first = await h.store.completeDecision({ ...w, fencingEpoch: epoch, result: { k: 1, a: [1, 2] } });
    const second = await h.store.completeDecision({ ...w, fencingEpoch: epoch, result: { a: [1, 2], k: 1 } }); // key order is irrelevant
    expect(second.replay).toBe(true);
    expect(second.outbox.seq).toBe(first.outbox.seq);
    expect(second.outbox.payload).toEqual(first.outbox.payload);
    expect(await count(r)).toBe(1);
    expect((await h.store.getRun(r))?.version).toBe(first.version);
  });

  it("a replay with a DIFFERENT result is PAYLOAD_MISMATCH: the stored payload never changes", async () => {
    const { r, w, epoch } = await claimed();
    const first = await h.store.completeDecision({ ...w, fencingEpoch: epoch, result: { v: 1 } });
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: epoch, result: { v: 2 } }))).toBe("PAYLOAD_MISMATCH");
    expect((await h.store.getOutbox(r))?.payload).toEqual(first.outbox.payload);
  });

  it("a result that is too large is refused before anything is written", async () => {
    const { r, w, epoch } = await claimed();
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: epoch, result: "x".repeat(70_000) }))).toBe("INVALID_INPUT");
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
  });

  it("20 concurrent completions by the holder (retries from several connections): one transition, one event, the rest are replays", async () => {
    const { r, w, epoch } = await claimed();
    const stores = Array.from({ length: 4 }, () => h.newStore());
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => stores[i % 4]!.completeDecision({ ...w, fencingEpoch: epoch, result: { same: true } })));
    expect(results.filter((x) => !x.replay)).toHaveLength(1);
    expect(new Set(results.map((x) => x.outbox.seq)).size).toBe(1);
    expect(await count(r)).toBe(1);
    expect((await h.store.getRun(r))?.version).toBe(3); // PENDING(0) -> AWAITING(1) -> APPROVED(2) -> DECIDED(3)
  });

  it("atomicity (decision side): if the run update fails, the outbox row is rolled back with it — no event without its decision", async () => {
    const { r, w, epoch } = await claimed();
    await h.owner.query(`CREATE FUNCTION ${h.schema}.boom() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure' USING ERRCODE = 'P0001'; END $f$`);
    await h.owner.query(`CREATE TRIGGER zz_boom BEFORE UPDATE ON ${h.schema}.runs FOR EACH ROW WHEN (NEW.state = 'DECIDED') EXECUTE FUNCTION ${h.schema}.boom()`);
    try {
      expect(await code(h.store.completeDecision({ ...w, fencingEpoch: epoch, result: {} }))).toBe("STORAGE_REJECTED");
    } finally { await h.owner.query(`DROP TRIGGER zz_boom ON ${h.schema}.runs`); await h.owner.query(`DROP FUNCTION ${h.schema}.boom()`); }
    expect(await count(r)).toBe(0);
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
    expect((await h.store.completeDecision({ ...w, fencingEpoch: epoch, result: {} })).state).toBe("DECIDED");
  });

  it("atomicity (refusal side): if the outbox insert fails, the refusal is not applied and not recorded — nothing half-done", async () => {
    const r = `o${++n}`;
    await awaitingRun(h, r);
    await h.owner.query(`CREATE FUNCTION ${h.schema}.boom2() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure' USING ERRCODE = 'P0001'; END $f$`);
    await h.owner.query(`CREATE TRIGGER zz_boom2 BEFORE INSERT ON ${h.schema}.outbox FOR EACH ROW EXECUTE FUNCTION ${h.schema}.boom2()`);
    try {
      expect(await code(h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol" }))).toBe("STORAGE_REJECTED");
    } finally { await h.owner.query(`DROP TRIGGER zz_boom2 ON ${h.schema}.outbox`); await h.owner.query(`DROP FUNCTION ${h.schema}.boom2()`); }
    expect((await h.store.getRun(r))?.state).toBe("AWAITING_APPROVAL");
    expect(await h.store.listDecisions(r)).toHaveLength(0);
    expect(await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol" })).toMatchObject({ applied: true });
  });

  it("a refusal's replay returns the same event id and leaves one event with the original payload", async () => {
    const r = `o${++n}`;
    await awaitingRun(h, r);
    const first = await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "r" });
    const second = await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol", reason: "r" });
    expect(second).toMatchObject({ replay: true, applied: true, outboxEventId: first.outboxEventId });
    expect(await count(r)).toBe(1);
  });

  it("dispatcher bookkeeping: pending events are listed in order, attempts are counted, dispatch needs an attempt, is idempotent and final; the payload never changes; an unknown event is an error", async () => {
    const a = await claimed(); const b = await claimed();
    await h.store.completeDecision({ ...a.w, fencingEpoch: a.epoch, result: 1 });
    await h.store.completeDecision({ ...b.w, fencingEpoch: b.epoch, result: 2 });
    const pending = (await h.store.listPendingOutbox(1000)).filter((x) => x.runId === a.r || x.runId === b.r);
    expect(pending.map((x) => x.runId)).toEqual([a.r, b.r]);
    const ev = pending[0]!.eventId;
    expect(await code(h.store.markOutboxDispatched(ev))).toBe("NO_ATTEMPT"); // "delivered" without ever trying is refused
    expect(await h.store.recordOutboxAttempt(ev)).toBe(1);
    expect(await h.store.recordOutboxAttempt(ev)).toBe(2);
    expect((await h.store.markOutboxDispatched(ev)).replay).toBe(false);
    expect((await h.store.markOutboxDispatched(ev)).replay).toBe(true);
    expect(await h.store.recordOutboxAttempt(ev)).toBe(2); // no longer counted once dispatched
    expect(await h.store.getOutbox(a.r)).toMatchObject({ status: "DISPATCHED", attempts: 2, payload: pending[0]!.payload });
    expect((await h.store.listPendingOutbox(1000)).some((x) => x.runId === a.r)).toBe(false);
    expect(await code(h.store.markOutboxDispatched("coordinator:v1:nope:RUN_REJECTED"))).toBe("EVENT_NOT_FOUND");
    expect(await code(h.store.recordOutboxAttempt("coordinator:v1:nope:RUN_REJECTED"))).toBe("EVENT_NOT_FOUND");
  });
});
