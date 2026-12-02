/**
 * Regression tests for the weaknesses found by the cold review of the late-signal work: behaviours that NO test pinned (each one has a mutant that survived the previous suite), plus the edge cases of the
 * budget policy and of the client-side validation. Skipped without a database; mandatory in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError, LIMITS, actionDigestOf } from "../../src/coordinator/index.js";
import { REQUESTER, actionOf, approvedRun, awaitingRun, coordinatorHarness, databaseAvailable, digestOf, identity, sleep, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof CoordinatorError ? e.code : `OTHER:${(e as Error).message}`; }
  return "NO_ERROR";
}

d("behaviours that were not pinned", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("kill"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const decided = async (): Promise<{ r: string; ev: string; epoch: number }> => {
    const r = `k${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    return { r, ev: (await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch })).outbox.eventId, epoch: c.fencingEpoch };
  };
  async function waitForLockWait(role: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (((await h.owner.query("SELECT 1 FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'", [role])).rowCount ?? 0) > 0) return;
      await sleep(25);
    }
    throw new Error("nobody waited for a lock");
  }

  it("SIGNAL vs ATTEMPT, concurrently: an attempt that arrives while a signal is UNCOMMITTED waits for it (it takes the run lock), then is REFUSED — it can never slip in between the signal's decision and its commit (kills the removal of FOR SHARE)", async () => {
    const { r, ev } = await decided();
    const reviewer = await h.pools.reviewer.connect();
    try {
      await reviewer.query("BEGIN");
      await reviewer.query(`SELECT * FROM ${h.schema}.record_decision($1, 'late', 'REJECT', 'carol', NULL, NULL)`, [r]); // the signal: its transaction is open, the run row is locked
      let settled = false;
      const attempt = h.store.recordOutboxAttempt(ev).then(() => "ATTEMPTED", (e: CoordinatorError) => e.code).finally(() => { settled = true; });
      await waitForLockWait(h.roles.dispatcher);
      expect(settled, "the attempt must WAIT for the uncommitted signal").toBe(false);
      await reviewer.query("COMMIT");
      expect(await attempt).toBe("BLOCKED_BY_LATE_SIGNAL");
    } finally { await reviewer.query("ROLLBACK").catch(() => undefined); reviewer.release(); }
    expect((await h.store.getOutbox(r))?.attempts).toBe(0);
  });

  it("the converse: an attempt that already holds the run lock makes a signal WAIT (and then lands as a latch): neither can pass the other unseen", async () => {
    const { r, ev } = await decided();
    const dispatcher = await h.pools.dispatcher.connect();
    try {
      await dispatcher.query("BEGIN");
      await dispatcher.query(`SELECT ${h.schema}.outbox_record_attempt($1)`, [ev]); // attempt recorded, transaction open: FOR SHARE on the run
      let settled = false;
      const signal = h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" }).finally(() => { settled = true; });
      await waitForLockWait(h.roles.reviewer);
      expect(settled).toBe(false);
      await dispatcher.query("COMMIT");
      expect((await signal).lateRefusal).toBe(true);
    } finally { await dispatcher.query("ROLLBACK").catch(() => undefined); dispatcher.release(); }
    expect(await h.store.dispatchGate(r)).toMatchObject({ blocked: true, reason: "LATE_REFUSAL" });
  });

  it("a signal may be answered while a stale expectedVersion is in play: a REFUSAL ignores expectedVersion (it is evaluated against the CURRENT state), any other decision is bounced by it", async () => {
    const r = `k${++n}`;
    await awaitingRun(h, r);
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "a", kind: "APPROVE", reviewerId: "alice", expectedVersion: 0 }))).toBe("VERSION_CONFLICT");
    expect(await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol", expectedVersion: 0 })).toMatchObject({ applied: true, run: { state: "REJECTED" } });
    const late = await decided();
    expect((await h.store.recordDecision({ runId: late.r, decisionId: "late", kind: "REJECT", reviewerId: "carol", expectedVersion: 1 })).lateRefusal).toBe(true); // stale version, signal still lands
    expect((await h.store.getRun(late.r))?.lateRefusalCount).toBe(1);
  });

  it("BUDGET CLASSES: 1000 NOT-applied rows (the spam sink) never block an APPLIED decision, an approver's own REVOKE or a refusal; applied rows have their own 1000; the sink's overflow is an explicit DECISION_LIMIT", async () => {
    const r = `k${++n}`;
    await awaitingRun(h, r, "ORDINARY", 2);
    await h.store.recordDecision({ runId: r, decisionId: "a", kind: "APPROVE", reviewerId: "alice" });
    // fill the sink with rows that are NOT applied (the same reviewer approving again)
    await h.owner.query(`INSERT INTO ${h.schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) SELECT $1, 'sink' || g, 'APPROVE', 'alice', 'HOST_ASSERTED', false, 'NOT_APPLIED:ALREADY_APPROVED', 'AWAITING_APPROVAL', 'AWAITING_APPROVAL' FROM generate_series(1, ${LIMITS.maxDecisions}) g`, [r]);
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "more", kind: "APPROVE", reviewerId: "alice" }))).toBe("DECISION_LIMIT"); // not applied: the sink is full, explicit error
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "revoke", kind: "REVOKE", reviewerId: "alice" }))).toBe("NO_ERROR"); // alice's REVOKE is APPLIED: not crowded out
    expect((await h.store.getRun(r))?.state).toBe("AWAITING_APPROVAL");
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "again", kind: "APPROVE", reviewerId: "alice" }))).toBe("NO_ERROR"); // so is a fresh approval
    expect(await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol" })).toMatchObject({ applied: true, run: { state: "REJECTED" } });
  }, 60_000);

  it("the applied-rows budget is real: a reviewer cycling approve/revoke is stopped at exactly 1000 applied rows with an explicit DECISION_LIMIT", async () => {
    const r = `k${++n}`;
    await awaitingRun(h, r, "ORDINARY", 2);
    await h.owner.query(`INSERT INTO ${h.schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) SELECT $1, 'ap' || g, 'REVOKE', 'ghost' || (g % 5), 'HOST_ASSERTED', true, 'APPLIED', 'AWAITING_APPROVAL', 'AWAITING_APPROVAL' FROM generate_series(1, ${LIMITS.maxDecisions}) g`, [r]);
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "a", kind: "APPROVE", reviewerId: "alice" }))).toBe("DECISION_LIMIT");
    expect(await h.store.recordDecision({ runId: r, decisionId: "no", kind: "REJECT", reviewerId: "carol" })).toMatchObject({ applied: true }); // a refusal has its own budget
  }, 60_000);

  it("ASYMMETRY at saturation, pinned: a refusal on a REJECTED or ABORTED run with a full refusal budget is NOT_RECORDED but raises NO latch (only a DECIDED run carries one); on a DECIDED run it does", async () => {
    for (const how of ["REJECTED", "ABORTED"] as const) {
      const r = `k${++n}`;
      await awaitingRun(h, r);
      if (how === "REJECTED") await h.store.recordDecision({ runId: r, decisionId: "first", kind: "REJECT", reviewerId: "carol" }); else await h.store.abortRun({ runId: r, actor: REQUESTER });
      await h.owner.query(`INSERT INTO ${h.schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) SELECT $1, 'f' || g, 'REJECT', 'carol', 'HOST_ASSERTED', false, 'NOT_APPLIED:X', $2, $2 FROM generate_series(1, ${LIMITS.maxRefusals}) g`, [r, how]);
      const res = await h.store.recordDecision({ runId: r, decisionId: "over", kind: "REJECT", reviewerId: "dave" });
      expect(res, how).toMatchObject({ applied: false, disposition: "NOT_RECORDED:REFUSAL_BUDGET_EXHAUSTED", lateRefusal: true });
      expect((await h.store.getRun(r))?.lateRefusalCount, `${how}: no latch on a run that is not DECIDED`).toBe(0);
    }
    const { r } = await decided();
    await h.owner.query(`INSERT INTO ${h.schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) SELECT $1, 'f' || g, 'REJECT', 'carol', 'HOST_ASSERTED', false, 'NOT_APPLIED:X', 'DECIDED', 'DECIDED' FROM generate_series(1, ${LIMITS.maxRefusals}) g`, [r]);
    await h.store.recordDecision({ runId: r, decisionId: "over", kind: "REJECT", reviewerId: "dave" });
    expect((await h.store.getRun(r))?.lateRefusalCount).toBe(1);
  });

  it("a STRANGER's revocation on a DECIDED run with a full sink is a plain DECISION_LIMIT (it is not a signal and raises no latch); an APPROVER's is NOT_RECORDED with lateRefusal false and the latch raised", async () => {
    const { r } = await decided();
    await h.owner.query(`INSERT INTO ${h.schema}.decisions (run_id, decision_id, kind, reviewer_id, identity_assurance, applied, disposition, state_before, state_after) SELECT $1, 'fill' || g, 'APPROVE', 'spam', 'HOST_ASSERTED', false, 'NOT_APPLIED:RUN_ALREADY_DECIDED', 'DECIDED', 'DECIDED' FROM generate_series(1, ${LIMITS.maxDecisions}) g`, [r]);
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "stranger", kind: "REVOKE", reviewerId: "mallory" }))).toBe("DECISION_LIMIT");
    expect((await h.store.getRun(r))?.lateRevocationCount).toBe(0);
    expect(await h.store.recordDecision({ runId: r, decisionId: "approver", kind: "REVOKE", reviewerId: "alice" })).toMatchObject({ applied: false, lateRefusal: false, disposition: "NOT_RECORDED:REVOCATION_BUDGET_EXHAUSTED" });
    expect((await h.store.getRun(r))?.lateRevocationCount).toBe(1);
  }, 60_000);

  it("a replay of a decision id with the SAME kind and reviewer but a DIFFERENT reason is DECISION_ID_REUSED (the reason is part of the decision)", async () => {
    const r = `k${++n}`;
    await awaitingRun(h, r);
    await h.store.recordDecision({ runId: r, decisionId: "d", kind: "REJECT", reviewerId: "carol", reason: "because" });
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "d", kind: "REJECT", reviewerId: "carol", reason: "something else" }))).toBe("DECISION_ID_REUSED");
    expect(await code(h.store.recordDecision({ runId: r, decisionId: "d", kind: "REJECT", reviewerId: "carol" }))).toBe("DECISION_ID_REUSED"); // no reason is a different reason too
    expect((await h.store.recordDecision({ runId: r, decisionId: "d", kind: "REJECT", reviewerId: "carol", reason: "because" })).replay).toBe(true);
  });

  it("a DECIDED run accepts NOTHING but a counter increment, even together with one (second layer, as the administrator): state, outcome, epoch, policy, digest and requester cannot be changed in the same statement", async () => {
    const { r } = await decided();
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" });
    for (const change of ["decided_fencing_epoch = decided_fencing_epoch + 1", "action_digest = repeat('0', 64)", "required_approvals = 2, sensitivity = 'SENSITIVE'", "requested_by = 'someone'", "outcome = 'REJECTED'"]) {
      const res = await h.owner.query(`UPDATE ${h.schema}.runs SET late_refusal_count = late_refusal_count + 1, version = version + 1, ${change} WHERE run_id = $1`, [r]).then(() => "ok", (e: Error) => e.message);
      expect(res, change).toMatch(/only accepts a late-signal counter increment|immutable|violates check/);
    }
    expect((await h.store.getRun(r))?.lateRefusalCount).toBe(1);
  });

  it("RAW input checks of the SQL functions (the client checks are not the only layer): an oversize action, a malformed digest, NULLs", async () => {
    const S = h.schema;
    const r = `k${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    await h.store.claimRun({ ...w, leaseMs: 60_000 });
    const raw = async (family: keyof typeof h.pools, sql: string, params: unknown[]): Promise<string> => h.pools[family].query(sql, params).then(() => "ok", (e: Error & { detail?: string }) => `${e.detail ?? "?"}:${e.message}`);
    expect(await raw("worker", `SELECT * FROM ${S}.complete_decision($1, 'w', 1, $2, $3, '{}'::jsonb)`, [r, w.claimToken, "x".repeat(LIMITS.maxPayloadBytes + 1)])).toMatch(/^INVALID_INPUT:action is missing or too large/);
    expect(await raw("worker", `SELECT * FROM ${S}.complete_decision($1, 'w', 1, $2, NULL, '{}'::jsonb)`, [r, w.claimToken])).toMatch(/^INVALID_INPUT:action is missing or too large/);
    expect(await raw("requester", `SELECT * FROM ${S}.request_approval('${r}', 'requester1', 'ORDINARY', NULL, NULL, $1)`, ["not-a-digest"])).toMatch(/^INVALID_INPUT:action digest must be/);
    expect(await raw("requester", `SELECT * FROM ${S}.request_approval('${r}', 'requester1', 'ORDINARY', NULL, NULL, NULL)`, [])).toMatch(/^INVALID_INPUT:action digest must be/);
  });

  it("CLIENT input checks: an action over 64 KB, with a NUL or with a lone surrogate is INVALID_INPUT before anything is sent; and a digest cannot even be computed for text that could never be completed", async () => {
    const r = `k${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    for (const [name, action] of [["too large", "x".repeat(LIMITS.maxPayloadBytes + 1)], ["NUL", "a\u0000b"], ["lone surrogate", "a\ud800b"]] as const) {
      const err = await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch, action }).catch((e: Error) => e);
      expect((err as CoordinatorError).code, name).toBe("INVALID_INPUT");
      expect((err as Error).message, name).toMatch(/action must be|text without NUL/);
    }
    expect(() => actionDigestOf("a\u0000b")).toThrow(/INVALID_INPUT/);
    expect(() => actionDigestOf("a\ud800b")).toThrow(/INVALID_INPUT/);
    expect(actionDigestOf(actionOf(r))).toBe(digestOf(r));
    expect((await h.store.getRun(r))?.state).toBe("APPROVED");
  });

  it("strict JSON reads every property ONCE: a getter that answers differently the second time cannot smuggle a BigInt or NaN past the check; -0 is normalized; the database still bounds the result its own way", async () => {
    const r = `k${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    let reads = 0;
    const sly = { get v(): unknown { return ++reads === 1 ? 1 : 10n; } };
    expect(await code(h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch, result: sly }))).toBe("NO_ERROR"); // the first read (1) is what is stored: exactly one read happened
    expect(reads).toBe(1);
    expect((await h.store.getOutbox(r))?.payload).toMatchObject({ result: { v: 1 } });
    const r2 = `k${++n}`;
    await approvedRun(h, r2);
    const w2 = identity(r2, "w");
    const c2 = await h.store.claimRun({ ...w2, leaseMs: 60_000 });
    const throwing = { get boom(): unknown { throw new Error("nope"); } };
    expect(await code(h.store.completeDecision({ ...w2, fencingEpoch: c2.fencingEpoch, result: throwing }))).toBe("INVALID_INPUT");
    expect(await code(h.store.completeDecision({ ...w2, fencingEpoch: c2.fencingEpoch, result: Array(4000).fill(1e300) }))).toBe("INVALID_INPUT"); // accepted by the client (28 KB compact), refused by the database (301 digits each): a clean typed error
    expect((await h.store.completeDecision({ ...w2, fencingEpoch: c2.fencingEpoch, result: { z: -0 } })).outbox.payload).toMatchObject({ result: { z: 0 } });
    expect((await h.store.getRun(r2))?.state).toBe("DECIDED");
  });

  it("a completion REPLAY after a late signal reports the CURRENT version (it changed because of the signal): the replay says so, nothing else differs", async () => {
    const r = `k${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    const first = await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch, result: { a: 1 } });
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" });
    const again = await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch, result: { a: 1 } });
    expect(again.replay).toBe(true);
    expect(again.outbox.eventId).toBe(first.outbox.eventId);
    expect(again.outbox.payload).toEqual(first.outbox.payload);
    expect(again.version).toBe(first.version + 1);
  });

  it("the event status is RE-READ under its lock before an attempt: a cancellation committed while the attempt waits for the run lock is answered NOT_PENDING (never a late trigger error, never an attempt on a cancelled event)", async () => {
    const { r, ev } = await decided();
    const canceller = await h.pools.dispatcher.connect();
    try {
      await canceller.query("BEGIN");
      await canceller.query(`SELECT ${h.schema}.outbox_cancel($1, 'dispatcher', 'not acting on it')`, [ev]); // event row locked, CANCELLED not yet committed
      let settled = false;
      const attempt = code(h.store.recordOutboxAttempt(ev)).finally(() => { settled = true; });
      await waitForLockWait(h.roles.dispatcher);
      expect(settled).toBe(false);
      await canceller.query("COMMIT");
      expect(await attempt).toBe("NOT_PENDING");
    } finally { await canceller.query("ROLLBACK").catch(() => undefined); canceller.release(); }
    expect((await h.store.getOutbox(r))?.attempts).toBe(0);
  });

  it("the delivery guard also holds against raw SQL as the administrator (second layer): an event with an attempt cannot be CANCELLED, an event never attempted cannot be UNCERTAIN, an UNCERTAIN one cannot be CANCELLED or PENDING", async () => {
    const { r, ev } = await decided();
    const raw = (sql: string): Promise<string> => h.owner.query(sql, [ev]).then(() => "ok", (e: Error) => e.message);
    const S = h.schema;
    expect(await raw(`UPDATE ${S}.outbox SET status = 'UNCERTAIN' WHERE event_id = $1`)).toMatch(/nothing was attempted/);
    await h.store.recordOutboxAttempt(ev);
    expect(await raw(`UPDATE ${S}.outbox SET status = 'CANCELLED' WHERE event_id = $1`)).toMatch(/an event with an attempt cannot be cancelled/);
    await h.store.markOutboxUncertain(ev, { reason: "no answer from the provider" });
    expect(await raw(`UPDATE ${S}.outbox SET status = 'CANCELLED' WHERE event_id = $1`)).toMatch(/cannot be cancelled|illegal|forbidden|transition/i);
    expect(await raw(`UPDATE ${S}.outbox SET status = 'PENDING' WHERE event_id = $1`)).toMatch(/illegal|forbidden|transition/i);
    expect((await h.store.getOutbox(r))?.status).toBe("UNCERTAIN");
  });

  it("strict JSON reports a cycle THROUGH AN ARRAY as a cycle (not as depth exhaustion)", async () => {
    const r = `k${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    const a: unknown[] = [1];
    a.push(a);
    const err = await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch, result: a }).catch((e: Error) => e);
    expect((err as CoordinatorError).code).toBe("INVALID_INPUT");
    expect((err as Error).message).toMatch(/cycle/);
  });

  it("D6: a connection killed BEFORE COMMIT (administrator termination while the call waits for a lock) is a typed CONNECTION_LOST, 'nothing was committed', and the run is untouched", async () => {
    const r = `k${++n}`;
    await awaitingRun(h, r);
    const holder = await h.owner.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM ${h.schema}.runs WHERE run_id = $1 FOR UPDATE`, [r]);
      const call = code(h.store.recordDecision({ runId: r, decisionId: "d", kind: "APPROVE", reviewerId: "alice" }));
      await waitForLockWait(h.roles.reviewer);
      await h.owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'", [h.roles.reviewer]);
      expect(await call).toBe("CONNECTION_LOST");
    } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
    expect((await h.store.getRun(r))?.state).toBe("AWAITING_APPROVAL");
  });

  it("D8: attempts only advance while an event is PENDING (raw SQL as the owner cannot bump them on an UNCERTAIN, DISPATCHED or resolved event)", async () => {
    const { ev } = await decided();
    await h.store.recordOutboxAttempt(ev);
    await h.store.markOutboxUncertain(ev, { reason: "no answer from the provider" });
    const bump = (): Promise<string> => h.owner.query(`UPDATE ${h.schema}.outbox SET attempts = attempts + 1 WHERE event_id = $1`, [ev]).then(() => "ok", (e: Error) => e.message);
    expect(await bump()).toMatch(/attempts only advance while an event is PENDING/);
    await h.store.markOutboxDispatched(ev, { note: "confirmed by the provider's own log" });
    expect(await bump()).toMatch(/attempts only advance while an event is PENDING|stays dispatched/);
  });

  it("D5: the store runs every transaction with synchronous_commit = on, whatever the database or the role says (a role configured with 'off' still gets 'on' inside a call)", async () => {
    const seen: string[] = [];
    await h.owner.query(`ALTER ROLE ${h.roles.requester} SET synchronous_commit = off`);
    try {
      const pool = h.pools.requester;
      const spyPool = new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); const q = c.query.bind(c); (c as any).query = async (...a: any[]) => { const res = await (q as any)(...a); const last = Array.isArray(res) ? res[res.length - 1] : res; if (last?.rows?.[0]?.sc !== undefined) seen.push(last.rows[0].sc); return res; }; return c; }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as typeof pool;
      const store = h.newStore((p, family) => (family === "requester" ? spyPool : p));
      await store.createRun({ runId: `k${++n}`, requestedBy: REQUESTER });
      expect(seen).toEqual(["on"]);
      expect((await h.owner.query("SELECT count(*)::int n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole, unnest(s.setconfig) c WHERE r.rolname = $1 AND c = 'synchronous_commit=off'", [h.roles.requester])).rows[0].n, "the role really is configured with off").toBe(1);
    } finally { await h.owner.query(`ALTER ROLE ${h.roles.requester} RESET synchronous_commit`); }
  });

  it("D5 (verification): if the session does NOT report synchronous_commit on/remote_apply after the store asked for it, the call is refused before any work is done", async () => {
    const pool = h.pools.requester;
    const lying = new Proxy(pool, { get(t, p, r) { if (p === "connect") return async () => { const c = await t.connect(); const q = c.query.bind(c); (c as any).query = async (...a: any[]) => { const res = await (q as any)(...a); const last = Array.isArray(res) ? res[res.length - 1] : res; if (last?.rows?.[0]?.sc !== undefined) last.rows[0].sc = "off"; return res; }; return c; }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as typeof pool;
    const store = h.newStore((p, family) => (family === "requester" ? lying : p));
    const runId = `k${++n}`;
    expect(await code(store.createRun({ runId, requestedBy: REQUESTER }))).toBe("STORAGE_REJECTED");
    expect(await h.store.getRun(runId), "nothing was written").toBeUndefined();
  });
});
