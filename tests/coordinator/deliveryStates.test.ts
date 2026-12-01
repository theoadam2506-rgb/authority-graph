/**
 * The delivery states of an outbox event and the CONTESTED event problem: an event can be delivered, cancelled BEFORE any attempt, or attempted with an UNCERTAIN outcome — and an uncertain delivery is never
 * turned into a guaranteed absence of delivery. The only way out of UNCERTAIN is a confirmation (DISPATCHED) or an audited resolution by the OPERATOR role (RESOLVED_NOT_DELIVERED), and the history keeps who,
 * why and when without ever being rewritten. Skipped without a database; mandatory in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorError } from "../../src/coordinator/index.js";
import { approvedRun, coordinatorHarness, databaseAvailable, identity, type CoordinatorHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof CoordinatorError ? e.code : `OTHER:${(e as Error).message}`; }
  return "NO_ERROR";
}

d("delivery states and contested events", () => {
  let h: CoordinatorHarness;
  beforeAll(async () => { h = await coordinatorHarness("deliv"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const decided = async (): Promise<{ r: string; ev: string }> => {
    const r = `d${++n}`;
    await approvedRun(h, r);
    const w = identity(r, "w");
    const c = await h.store.claimRun({ ...w, leaseMs: 60_000 });
    return { r, ev: (await h.store.completeDecision({ ...w, fencingEpoch: c.fencingEpoch })).outbox.eventId };
  };
  const status = async (r: string): Promise<string | undefined> => (await h.store.getOutbox(r))?.status;
  const history = async (ev: string): Promise<string[]> => (await h.store.deliveryHistory(ev)).map((x) => `${x.from}>${x.to}:${x.actor}:${x.attemptsThen}`);

  it("CANCELLED before any attempt: allowed, audited, final; the event can no longer be attempted or dispatched", async () => {
    const { r, ev } = await decided();
    expect(await h.store.cancelOutboxEvent(ev, { actor: "disp-1", reason: "the decision was contested" })).toEqual({ replay: false });
    expect(await status(r)).toBe("CANCELLED");
    expect(await history(ev)).toEqual(["PENDING>CANCELLED:disp-1:0"]);
    expect((await h.store.deliveryHistory(ev))[0]?.note).toBe("the decision was contested");
    expect(await h.store.cancelOutboxEvent(ev, { actor: "disp-1", reason: "the decision was contested" })).toEqual({ replay: true }); // idempotent
    expect(await code(h.store.recordOutboxAttempt(ev))).toBe("NOT_PENDING");
    expect(await code(h.store.markOutboxDispatched(ev))).toBe("ILLEGAL_TRANSITION"); // a cancelled event cannot be "delivered"
    expect(await code(h.store.markOutboxUncertain(ev, { reason: "whatever" }))).toBe("ILLEGAL_TRANSITION");
    expect((await h.store.listPendingOutbox(1000)).some((e) => e.eventId === ev)).toBe(false);
  });

  it("a contested decision (late refusal) can be CANCELLED by the dispatcher that was stopped before it acted — the way a blocked event is closed honestly", async () => {
    const { r, ev } = await decided();
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" });
    expect(await code(h.store.recordOutboxAttempt(ev))).toBe("BLOCKED_BY_LATE_SIGNAL");
    expect((await h.store.cancelOutboxEvent(ev, { reason: "blocked by a late refusal" })).replay).toBe(false);
    expect(await status(r)).toBe("CANCELLED");
  });

  it("an event that was ATTEMPTED cannot be cancelled (that would turn 'maybe delivered' into 'not delivered'): it can only become UNCERTAIN", async () => {
    const { r, ev } = await decided();
    await h.store.recordOutboxAttempt(ev);
    expect(await code(h.store.cancelOutboxEvent(ev, { reason: "changed my mind" }))).toBe("ATTEMPTED_EVENT");
    expect(await status(r)).toBe("PENDING");
    expect(await code(h.store.markOutboxUncertain(ev, { reason: "x" }))).toBe("INVALID_INPUT"); // a reason of 3+ characters is required
    expect(await h.store.markOutboxUncertain(ev, { actor: "disp-2", reason: "the process crashed after sending" })).toEqual({ replay: false });
    expect(await status(r)).toBe("UNCERTAIN");
    expect(await h.store.markOutboxUncertain(ev, { actor: "disp-2", reason: "the process crashed after sending" })).toEqual({ replay: true });
    expect(await history(ev)).toEqual(["PENDING>UNCERTAIN:disp-2:1"]);
  });

  it("an UNCERTAIN delivery is never turned into an absence: it cannot be cancelled, cannot go back to PENDING, cannot be attempted again — only confirmed or resolved by the operator", async () => {
    const { r, ev } = await decided();
    await h.store.recordOutboxAttempt(ev);
    await h.store.markOutboxUncertain(ev, { reason: "unknown outcome" });
    expect(await code(h.store.cancelOutboxEvent(ev, { reason: "never mind" }))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.store.recordOutboxAttempt(ev))).toBe("UNCERTAIN_EVENT");
    expect((await h.store.listPendingOutbox(1000)).some((e) => e.eventId === ev)).toBe(false);
    expect((await h.store.listOutboxByStatus("UNCERTAIN")).some((e) => e.eventId === ev)).toBe(true);
    // the administrator (second layer, raw SQL) cannot do it either
    for (const to of ["CANCELLED", "PENDING"]) {
      const res = await h.owner.query(`UPDATE ${h.schema}.outbox SET status = $2 WHERE event_id = $1`, [ev, to]).then(() => "ok", (e: Error) => e.message);
      expect(res, to).toMatch(/illegal delivery transition|cannot be cancelled/);
    }
    expect(await status(r)).toBe("UNCERTAIN");
  });

  it("an UNCERTAIN delivery that is CONFIRMED becomes DISPATCHED (audited), and a mark_dispatched with nothing attempted is refused", async () => {
    const { r, ev } = await decided();
    expect(await code(h.store.markOutboxDispatched(ev))).toBe("NO_ATTEMPT");
    expect(await code(h.store.markOutboxUncertain(ev, { reason: "abc" }))).toBe("NO_ATTEMPT"); // nothing attempted, nothing uncertain
    await h.store.recordOutboxAttempt(ev);
    await h.store.markOutboxUncertain(ev, { reason: "unknown outcome" });
    expect(await h.store.markOutboxDispatched(ev, { actor: "disp-3", note: "the provider confirms receipt 4711" })).toEqual({ replay: false });
    expect(await status(r)).toBe("DISPATCHED");
    expect(await history(ev)).toEqual(["PENDING>UNCERTAIN:dispatcher:1", "UNCERTAIN>DISPATCHED:disp-3:1"]);
  });

  it("the OPERATOR closes an UNCERTAIN delivery: DELIVERED -> DISPATCHED, NOT_DELIVERED -> RESOLVED_NOT_DELIVERED (a state of its own, never CANCELLED), with actor and evidence in an append-only history that still shows the uncertain period", async () => {
    const a = await decided(); const b = await decided();
    for (const { ev } of [a, b]) { await h.store.recordOutboxAttempt(ev); await h.store.markOutboxUncertain(ev, { reason: "unknown outcome" }); }
    expect(await code(h.store.resolveUncertainDelivery(a.ev, { resolution: "NOT_DELIVERED", actor: "ops-1", evidence: "short" }))).toBe("INVALID_INPUT");
    expect(await code(h.store.resolveUncertainDelivery(a.ev, { resolution: "MAYBE" as never, actor: "ops-1", evidence: "provider logs show no call" }))).toBe("INVALID_INPUT");
    expect(await h.store.resolveUncertainDelivery(a.ev, { resolution: "NOT_DELIVERED", actor: "ops-1", evidence: "provider logs show no call for this key" })).toEqual({ replay: false });
    expect(await status(a.r)).toBe("RESOLVED_NOT_DELIVERED");
    expect(await h.store.resolveUncertainDelivery(a.ev, { resolution: "NOT_DELIVERED", actor: "ops-1", evidence: "provider logs show no call for this key" })).toEqual({ replay: true });
    expect(await history(a.ev)).toEqual(["PENDING>UNCERTAIN:dispatcher:1", "UNCERTAIN>RESOLVED_NOT_DELIVERED:ops-1:1"]); // the uncertain period is NOT erased
    expect((await h.store.deliveryHistory(a.ev))[1]?.note).toBe("provider logs show no call for this key");
    expect(await code(h.store.resolveUncertainDelivery(a.ev, { resolution: "DELIVERED", actor: "ops-1", evidence: "changed my mind about it" }))).toBe("ILLEGAL_TRANSITION"); // final
    expect(await code(h.store.markOutboxDispatched(a.ev))).toBe("ILLEGAL_TRANSITION");
    expect(await h.store.resolveUncertainDelivery(b.ev, { resolution: "DELIVERED", actor: "ops-2", evidence: "the provider confirmed order 4711" })).toEqual({ replay: false });
    expect(await status(b.r)).toBe("DISPATCHED");
    expect((await h.owner.query(`SELECT dispatched_at IS NOT NULL AS d FROM ${h.schema}.outbox WHERE event_id = $1`, [b.ev])).rows[0].d).toBe(true);
    const pend = await decided();
    expect(await code(h.store.resolveUncertainDelivery(pend.ev, { resolution: "NOT_DELIVERED", actor: "ops-1", evidence: "this one is not even uncertain" }))).toBe("ILLEGAL_TRANSITION"); // only an UNCERTAIN event can be resolved
  });

  it("duties are separated: the dispatcher cannot resolve, the operator cannot attempt, cancel, mark or dispatch", async () => {
    const { ev } = await decided();
    const S = h.schema;
    const asRole = async (family: keyof typeof h.pools, sql: string): Promise<string> => h.pools[family].query(sql, [ev]).then(() => "ok", (e: Error) => e.message);
    expect(await asRole("dispatcher", `SELECT ${S}.outbox_resolve_uncertain($1, 'DELIVERED', 'op', 'ten chars of evidence')`)).toMatch(/permission denied for function/);
    for (const fn of ["outbox_record_attempt($1)", "outbox_cancel($1, 'op', 'abc')", "outbox_mark_uncertain($1, 'op', 'abc')", "outbox_mark_dispatched($1, 'op', NULL)"]) expect(await asRole("operator", `SELECT ${S}.${fn}`), fn).toMatch(/permission denied for function/);
    for (const family of ["requester", "reviewer", "worker", "reader"] as const) expect(await asRole(family, `SELECT ${S}.outbox_resolve_uncertain($1, 'DELIVERED', 'op', 'ten chars of evidence')`), family).toMatch(/permission denied for function/);
  });

  it("the history is append-only and the status machine holds for the administrator too (second layer)", async () => {
    const a = await decided();
    await h.store.cancelOutboxEvent(a.ev, { reason: "cancelled for the test" });
    const raw = async (sql: string): Promise<string> => h.owner.query(sql, [a.ev]).then(() => "ok", (e: Error) => e.message);
    expect(await raw(`UPDATE ${h.schema}.outbox_history SET note = 'rewritten' WHERE event_id = $1`)).toMatch(/UPDATE .* forbidden/);
    expect(await raw(`DELETE FROM ${h.schema}.outbox_history WHERE event_id = $1`)).toMatch(/DELETE .* forbidden/);
    expect(await h.owner.query(`TRUNCATE ${h.schema}.outbox_history CASCADE`).then(() => "ok", (e: Error) => e.message)).toMatch(/TRUNCATE .* forbidden/);
    expect(await raw(`UPDATE ${h.schema}.outbox SET status = 'DISPATCHED', dispatched_at = now() WHERE event_id = $1`)).toMatch(/illegal delivery transition/); // CANCELLED is final
    expect(await raw(`UPDATE ${h.schema}.outbox SET status = 'PENDING' WHERE event_id = $1`)).toMatch(/illegal delivery transition/);
    for (const [family, pool] of Object.entries(h.pools)) expect(await pool.query(`INSERT INTO ${h.schema}.outbox_history (event_id, from_status, to_status, actor, attempts_then) VALUES ($1, 'PENDING', 'DISPATCHED', 'x', 0)`, [a.ev]).then(() => "ok", (e: Error) => e.message), family).toMatch(/permission denied/);
  });

  it("the events ABOUT late signals stay deliverable on a contested run (only the contested decision event is blocked)", async () => {
    const { r } = await decided();
    await h.store.recordDecision({ runId: r, decisionId: "late", kind: "REJECT", reviewerId: "carol" });
    const lateEvent = (await h.store.listOutbox(r)).find((e) => e.kind === "RUN_LATE_REFUSAL")!;
    expect(await h.store.recordOutboxAttempt(lateEvent.eventId)).toBe(1); // a dispatcher must be able to deliver the refusal itself
    expect((await h.store.markOutboxDispatched(lateEvent.eventId)).replay).toBe(false);
    expect((await h.store.getOutbox(r))?.status).toBe("PENDING");
  });
});
