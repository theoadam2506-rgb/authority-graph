/**
 * The SQL contract of D1: action registry, deliveries, claims and fencing, the evidence discipline of every transition, the append-only hash-chained journal, operator decisions and generations.
 * Real roles, real server. No Authority, no effect, no network: the steps are assertions the tests make in the name of a worker.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveActionId, deriveIdempotencyKey } from "../../src/dispatcher/ids.js";
import { ENFORCEMENT_POINT, TICKET_FIELDS, absentEstablished, actionFor, code, dispatcherHarness, databaseAvailable, newToken, sleep, ticketFor, type DispatcherHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("action registry", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("actions"); });
  afterAll(async () => { await h?.close(); });

  it("registers a text whose sha-256 is the digest; a replay is acknowledged; a text for another digest is refused (no substitution)", async () => {
    const { text, digest } = actionFor("a1");
    expect((await h.call("ingest", "register_action", ["a1", digest, text])).rows[0].register_action).toBe(false);
    expect((await h.call("ingest", "register_action", ["a1", digest, text])).rows[0].register_action).toBe(true);
    const other = actionFor("a1", { sku: "OTHER" });
    expect(await code(h.call("ingest", "register_action", ["a1", digest, other.text]))).toBe("DIGEST_MISMATCH");
    expect(await code(h.call("ingest", "register_action", ["a1", other.digest, text]))).toBe("DIGEST_MISMATCH");
    expect((await h.owner.query(`SELECT count(*)::int n FROM ${h.schema}.actions WHERE run_id = 'a1'`)).rows[0].n).toBe(1);
  });
  it("refuses non-JSON, non-object JSON, oversize, NUL-free garbage and malformed ids (nothing is stored)", async () => {
    const sha = (t: string): string => createHash("sha256").update(t, "utf8").digest("hex");
    for (const t of ["not json", "[1,2]", '"x"', "12", "null", "{"]) expect(await code(h.call("ingest", "register_action", ["a2", sha(t), t])), t).not.toBe("NO_ERROR");
    const big = `{"a":"${"x".repeat(70_000)}"}`;
    expect(await code(h.call("ingest", "register_action", ["a2", sha(big), big]))).toBe("INVALID_INPUT");
    expect(await code(h.call("ingest", "register_action", ["bad:id", sha("{}"), "{}"]))).toBe("INVALID_INPUT");
    expect(await code(h.call("ingest", "register_action", ["a2", "A".repeat(64), "{}"]))).toBe("INVALID_INPUT");
    expect(await code(h.call("ingest", "register_action", ["a2", null, "{}"]))).toBe("INVALID_INPUT");
    expect((await h.owner.query(`SELECT count(*)::int n FROM ${h.schema}.actions WHERE run_id = 'a2'`)).rows[0].n).toBe(0);
  });
  it("the registry is append-only (UPDATE, DELETE, TRUNCATE refused even for the owner)", async () => {
    const { text, digest } = actionFor("a3");
    await h.call("ingest", "register_action", ["a3", digest, text]);
    for (const sql of [`UPDATE ${h.schema}.actions SET action_text = '{}' WHERE run_id = 'a3'`, `DELETE FROM ${h.schema}.actions WHERE run_id = 'a3'`, `TRUNCATE ${h.schema}.actions CASCADE`]) {
      expect(await h.owner.query(sql).then(() => "ok", (e: Error) => e.message), sql).toMatch(/forbidden/);
    }
  });
});

d("deliveries and claims", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("claims"); });
  afterAll(async () => { await h?.close(); });

  it("a delivery needs a registered action, an event id that IS the decision event of the run, and is idempotent on its facts", async () => {
    const { text, digest } = actionFor("c1");
    const event = "coordinator:v1:c1:RUN_APPROVED_DECIDED";
    expect(await code(h.call("worker", "open_delivery", [event, "c1", digest, 1]))).toBe("ACTION_NOT_REGISTERED");
    await h.call("ingest", "register_action", ["c1", digest, text]);
    expect(await code(h.call("worker", "open_delivery", ["coordinator:v1:other:RUN_APPROVED_DECIDED", "c1", digest, 1]))).toBe("EVENT_RUN_MISMATCH");
    expect(await code(h.call("worker", "open_delivery", ["coordinator:v1:c1:RUN_REJECTED", "c1", digest, 1]))).toBe("INVALID_INPUT");
    expect(await code(h.call("worker", "open_delivery", [event, "c1", digest, 0]))).toBe("INVALID_INPUT");
    const first = (await h.call("worker", "open_delivery", [event, "c1", digest, 5])).rows[0];
    expect(first).toMatchObject({ out_state: "NEW", out_generation: 1, out_replay: false });
    expect(first.out_action_id).toBe(deriveActionId({ runId: "c1", actionDigest: digest, generation: 1 }));
    expect(first.out_idempotency_key).toBe(deriveIdempotencyKey(event));
    expect((await h.call("worker", "open_delivery", [event, "c1", digest, 5])).rows[0].out_replay).toBe(true);
    expect(await code(h.call("worker", "open_delivery", [event, "c1", digest, 6]))).toBe("DELIVERY_MISMATCH");
  });

  it("an action registered for a run cannot be used by a delivery of another run or another digest (foreign key)", async () => {
    const a = actionFor("c2"); const b = actionFor("c2", { x: 2 });
    await h.call("ingest", "register_action", ["c2", a.digest, a.text]);
    expect(await code(h.call("worker", "open_delivery", ["coordinator:v1:c2:RUN_APPROVED_DECIDED", "c2", b.digest, 1]))).toBe("ACTION_NOT_REGISTERED");
  });

  it("claims: a retry with the same worker AND token replays; another token or another worker is CLAIM_HELD; the token is a secret (a second process sharing the worker id gets nothing)", async () => {
    const dl = await h.openDelivery("c3");
    const token = newToken();
    const first = (await h.call("worker", "claim_delivery", ["w-a", token, 60_000, dl.eventId])).rows[0];
    expect(first).toMatchObject({ out_epoch: "1", out_replay: false });
    expect((await h.call("worker", "claim_delivery", ["w-a", token, 60_000, dl.eventId])).rows[0]).toMatchObject({ out_epoch: "1", out_replay: true });
    expect(await code(h.call("worker", "claim_delivery", ["w-a", newToken(), 60_000, dl.eventId]))).toBe("CLAIM_HELD");
    expect(await code(h.call("worker", "claim_delivery", ["w-b", token, 60_000, dl.eventId]))).toBe("CLAIM_HELD");
    expect(await code(h.call("worker", "claim_delivery", ["w-a", "short", 60_000, dl.eventId]))).toBe("INVALID_INPUT");
    expect(await code(h.call("worker", "claim_delivery", ["w-a", token, 5, dl.eventId]))).toBe("INVALID_INPUT");
  });

  it("FENCING: after an expiry and a takeover the previous holder is refused by every writer (steps, advance, renew, release), with its old epoch AND with a guessed new one", async () => {
    const dl = await h.openDelivery("c4");
    const old = await h.claim(dl.eventId, "w-old");
    await h.forceExpire(dl.eventId);
    const heir = await h.claim(dl.eventId, "w-heir");
    expect(heir.epoch).toBe(old.epoch + 1);
    for (const stale of [old, { ...old, epoch: heir.epoch }, { ...heir, token: old.token }, { ...heir, workerId: "w-old" }]) {
      expect(await code(h.step(stale, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" }))).toBe("STALE_FENCING");
      expect(await code(h.advance(stale, "BLOCKED", { reason: "SOME_REASON" }))).toBe("STALE_FENCING");
      expect(await code(h.call("worker", "renew_delivery_claim", [stale.eventId, stale.workerId, stale.epoch, stale.token, 60_000]))).toBe("STALE_FENCING");
      expect(await code(h.call("worker", "release_delivery_claim", [stale.eventId, stale.workerId, stale.epoch, stale.token]))).toBe("STALE_FENCING");
    }
    expect((await h.step(heir, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" }))).toBe(1);
  });

  it("an EXPIRED or RELEASED claim writes nothing (CLAIM_EXPIRED), a renewal never shortens a lease, and a release is idempotent", async () => {
    const dl = await h.openDelivery("c5");
    const c = await h.claim(dl.eventId);
    const before = (await h.owner.query(`SELECT lease_expires_at FROM ${h.schema}.deliveries WHERE event_id = $1`, [dl.eventId])).rows[0].lease_expires_at as Date;
    await h.call("worker", "renew_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token, 10]);
    const after = (await h.owner.query(`SELECT lease_expires_at FROM ${h.schema}.deliveries WHERE event_id = $1`, [dl.eventId])).rows[0].lease_expires_at as Date;
    expect(after.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect((await h.call("worker", "release_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token])).rows[0].release_delivery_claim).toBe(false);
    expect((await h.call("worker", "release_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token])).rows[0].release_delivery_claim).toBe(true);
    expect(await code(h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" }))).toBe("CLAIM_EXPIRED");
    expect(await code(h.call("worker", "renew_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token, 60_000]))).toBe("CLAIM_EXPIRED");
  });

  it("claim_delivery without an event picks the oldest claimable delivery, skips locked and operator-owned ones, and returns nothing when there is none", async () => {
    const hh = await dispatcherHarness("claimnext");
    try {
      expect((await hh.call("worker", "claim_delivery", ["w1", newToken(), 60_000, null])).rows).toHaveLength(0);
      const a = await hh.openDelivery("n1"); const b = await hh.openDelivery("n2");
      const first = (await hh.call("worker", "claim_delivery", ["w1", newToken(), 60_000, null])).rows[0];
      expect(first.out_event).toBe(a.eventId);
      const second = (await hh.call("worker", "claim_delivery", ["w2", newToken(), 60_000, null])).rows[0];
      expect(second.out_event).toBe(b.eventId);
      expect((await hh.call("worker", "claim_delivery", ["w3", newToken(), 60_000, null])).rows).toHaveLength(0);
      await hh.forceState(a.eventId, "NEEDS_RECONCILIATION"); await hh.forceExpire(a.eventId);
      expect((await hh.call("worker", "claim_delivery", ["w3", newToken(), 60_000, null])).rows).toHaveLength(0);
      expect(await code(hh.call("worker", "claim_delivery", ["w3", newToken(), 60_000, a.eventId]))).toBe("NOT_CLAIMABLE");
    } finally { await hh.close(); }
  });

  it("12 concurrent claimers of the same delivery: exactly one wins, the others get CLAIM_HELD", async () => {
    const dl = await h.openDelivery("c6");
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => code(h.call("worker", "claim_delivery", [`w-${i}`, newToken(), 60_000, dl.eventId]))));
    expect(results.filter((r) => r === "NO_ERROR")).toHaveLength(1);
    expect(results.filter((r) => r === "CLAIM_HELD")).toHaveLength(11);
    expect((await h.owner.query(`SELECT claim_epoch::int e FROM ${h.schema}.deliveries WHERE event_id = $1`, [dl.eventId])).rows[0].e).toBe(1);
  });

  it("concurrent claim_delivery(NULL) never hands the same delivery to two workers", async () => {
    const hh = await dispatcherHarness("claimrace");
    try {
      for (let i = 0; i < 6; i++) await hh.openDelivery(`r${i}`);
      const got = await Promise.all(Array.from({ length: 10 }, (_, i) => hh.call("worker", "claim_delivery", [`w${i}`, newToken(), 60_000, null]).then((r) => r.rows[0]?.out_event as string | undefined, () => undefined)));
      const events = got.filter((e): e is string => e !== undefined);
      expect(new Set(events).size).toBe(events.length);
      expect(events.length).toBe(6);
    } finally { await hh.close(); }
  });
});

d("evidence, steps and the journal", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("steps"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const fresh = async (to?: string): Promise<{ c: Awaited<ReturnType<DispatcherHarness["claim"]>>; eventId: string; actionId: string }> => {
    const dl = await h.openDelivery(`s${++n}`);
    const c = await h.claim(dl.eventId);
    const { actionId } = to === undefined ? { actionId: deriveActionId({ runId: `s${n}`, actionDigest: dl.digest, generation: 1 }) } : await h.drive(c, to);
    return { c, eventId: dl.eventId, actionId };
  };

  it("THE HAPPY PATH: NEW to DONE through the legitimate steps; every transition consumed its own step; the journal is a gapless hash chain that can be recomputed", async () => {
    const { c, eventId } = await fresh("DONE");
    const row = (await h.owner.query(`SELECT state, version::int v, last_evidence_seq FROM ${h.schema}.deliveries WHERE event_id = $1`, [eventId])).rows[0];
    expect(row.state).toBe("DONE");
    const steps = (await h.owner.query(`SELECT seq, generation, kind, attempt, phase, outcome, detail, prev_hash, hash FROM ${h.schema}.steps WHERE event_id = $1 ORDER BY seq`, [eventId])).rows;
    expect(steps).toHaveLength(13); // one GATE, 2+2+2 brackets, EFFECT intent+result, REPORT 2, MARK 2 ... exactly the steps the drive wrote
    let prev = "0".repeat(64);
    for (const s of steps) {
      expect(s.prev_hash).toBe(prev);
      // jsonb::text spacing differs from JSON.stringify: recompute from the server's own text instead
      const text = (await h.owner.query(`SELECT detail::text t FROM ${h.schema}.steps WHERE event_id = $1 AND seq = $2`, [eventId, s.seq])).rows[0].t as string;
      expect(s.hash).toBe(createHash("sha256").update(`${prev}|${eventId}|${s.seq}|${s.generation}|${s.kind}|${s.attempt}|${s.phase}|${s.outcome}|${text}`, "utf8").digest("hex"));
      prev = s.hash;
    }
    expect(await code(h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" }))).not.toBe("NO_ERROR"); // DONE is final
  });

  it("NO EVIDENCE, NO TRANSITION: every transition needs an unused step of the right kind and outcome", async () => {
    const { c } = await fresh();
    expect(await code(h.advance(c, "VERIFIED"))).toBe("NO_EVIDENCE");
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "BLOCKED" }); // a gate that says BLOCKED does not justify VERIFIED
    expect(await code(h.advance(c, "VERIFIED"))).toBe("NO_EVIDENCE");
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" });
    expect((await h.advance(c, "VERIFIED")).rows[0].out_state).toBe("VERIFIED");
    // the same step cannot justify a second transition
    expect(await code(h.advance(c, "ATTEMPTED"))).toBe("NO_EVIDENCE");
    await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING");
    expect(await code(h.advance(c, "ATTEMPTED")), "an INTENT is not a result").toBe("NO_EVIDENCE");
    await h.step(c, "OUTBOX_ATTEMPT", "RESULT", "UNKNOWN");
    expect(await code(h.advance(c, "ATTEMPTED")), "an UNKNOWN result is not a success").toBe("NO_EVIDENCE");
  });

  it("an INTENT and a RESULT bracket an interaction: a RESULT without its INTENT is refused, a repeated INTENT/RESULT is the same step, a different RESULT is a STEP_CONFLICT", async () => {
    const { c } = await fresh("VERIFIED");
    expect(await code(h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_OK"))).toBe("NO_INTENT");
    const i1 = await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING");
    expect(await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING")).toBe(i1);
    const r1 = await h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_OK", { attempts: 1 });
    expect(await h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_OK", { attempts: 1 })).toBe(r1);
    expect(await code(h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_REFUSED", { attempts: 1 }))).toBe("STEP_CONFLICT");
    expect(await code(h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_OK", { attempts: 2 }))).toBe("STEP_CONFLICT");
  });

  it("a step is allowed only in the states of its kind, with a coherent phase and outcome and a bounded object detail", async () => {
    const { c } = await fresh();
    expect(await code(h.step(c, "EFFECT", "INTENT", "PENDING"))).toBe("STEP_NOT_ALLOWED");
    expect(await code(h.step(c, "REDEEM", "INTENT", "PENDING"))).toBe("STEP_NOT_ALLOWED");
    expect(await code(h.step(c, "GATE", "INTENT", "PENDING"))).toBe("STEP_NOT_ALLOWED");
    expect(await code(h.step(c, "GATE", "OBSERVATION", "DEFINITE_OK"))).toBe("INVALID_INPUT");
    expect(await code(h.step(c, "NOPE", "OBSERVATION", "OBSERVED"))).not.toBe("NO_ERROR");
    expect(await code(h.call("worker", "record_step", [c.eventId, c.workerId, c.epoch, c.token, "GATE", "OBSERVATION", "OBSERVED", '[1]']))).toBe("INVALID_INPUT");
    expect(await code(h.call("worker", "record_step", [c.eventId, c.workerId, c.epoch, c.token, "GATE", "OBSERVATION", "OBSERVED", JSON.stringify({ x: "y".repeat(20_000) })]))).toBe("INVALID_INPUT");
    expect(await code(h.call("worker", "record_step", [c.eventId, c.workerId, c.epoch, c.token, "GATE", "OBSERVATION", "OBSERVED", null]))).toBe("INVALID_INPUT");
  });

  it("TICKET: AUTHORIZED carries Authority's ticket FOR THIS ACTION at THIS enforcement point, unexpired and complete; a ticket anywhere else is refused", async () => {
    const { c, actionId } = await fresh("ATTEMPTED");
    await h.step(c, "AUTHORIZE", "INTENT", "PENDING");
    await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_OK", { status: "AUTHORIZED" });
    const future = new Date(Date.now() + 600_000);
    type Case = [string, { ticket?: Record<string, unknown>; ticketExpires?: Date; decisionSequence?: number }, string];
    const ok = ticketFor(actionId);
    const bad: Case[] = [
      ["no ticket", { ticketExpires: future, decisionSequence: 7 }, "INVALID_TICKET"], ["no expiry", { ticket: ok.ticket, decisionSequence: 7 }, "INVALID_TICKET"], ["no decision sequence", { ticket: ok.ticket, ticketExpires: ok.ticketExpires }, "INVALID_TICKET"],
      ["another action id", ticketFor("disp1-" + "0".repeat(64)), "TICKET_MISMATCH"], ["another enforcement point", ticketFor(actionId, { fields: { enforcementPointId: "someone-else" } }), "TICKET_MISMATCH"],
      ["no capability id", ticketFor(actionId, { fields: { capabilityId: "" } }), "INVALID_TICKET"], ["no agent", ticketFor(actionId, { fields: { agentId: undefined } }), "INVALID_TICKET"],
      ["no fingerprint", ticketFor(actionId, { fields: { fingerprint: "" } }), "INVALID_TICKET"], ["already expired (consistent with its own expiry)", ticketFor(actionId, { expiresAt: new Date(Date.now() - 1000) }), "TICKET_EXPIRED"],
      ["ANOTHER AGENT than the registered action", ticketFor(actionId, { agentId: "agent-EVIL" }), "TICKET_MISMATCH"],
      ["an expiry stored that is not the ticket's", { ticket: ok.ticket, ticketExpires: new Date(Date.now() + 9_000_000), decisionSequence: 7 }, "TICKET_MISMATCH"],
      ["a decision sequence stored that is not the ticket's", { ticket: ok.ticket, ticketExpires: ok.ticketExpires, decisionSequence: 999 }, "TICKET_MISMATCH"],
      ["an unparsable expiry in the ticket", { ticket: { ...ok.ticket, expiresAt: "tomorrow-ish" }, ticketExpires: ok.ticketExpires, decisionSequence: 7 }, "TICKET_MISMATCH"],
      ["a decision sequence that is not a number", { ticket: { ...ok.ticket, decisionSequence: "seven" }, ticketExpires: ok.ticketExpires, decisionSequence: 7 }, "TICKET_MISMATCH"],
    ];
    for (const [name, extra, expected] of bad) expect(await code(h.advance(c, "AUTHORIZED", extra)), name).toBe(expected);
    expect((await h.advance(c, "AUTHORIZED", ticketFor(actionId))).rows[0].out_state).toBe("AUTHORIZED");
    expect(ENFORCEMENT_POINT).toBeTruthy();
  });

  it("a ticket travels only with AUTHORIZED, and a delivery cannot be AUTHORIZED without one (also by raw SQL as the owner: CHECK constraint)", async () => {
    const { c, actionId, eventId } = await fresh("VERIFIED");
    expect(await code(h.advance(c, "BLOCKED", { reason: "SOME_REASON", ticket: TICKET_FIELDS(actionId) }))).toBe("INVALID_INPUT");
    await h.forceState(eventId, "ATTEMPTED");
    expect(await h.owner.query(`UPDATE ${h.schema}.deliveries SET state = 'AUTHORIZED', version = version + 1 WHERE event_id = $1`, [eventId]).then(() => "ok", (e: Error) => e.message)).toMatch(/check constraint|violates|dispatcher:/i);
  });

  it("ticket expiry sends AUTHORIZED back to ATTEMPTED (same action id) only on a gate observation that says so", async () => {
    const { c, eventId } = await fresh("AUTHORIZED");
    await h.ageTicket(eventId, 1000); // the database says it expired; the evidence is the second condition
    expect(await code(h.advance(c, "ATTEMPTED"))).toBe("NO_EVIDENCE");
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" });
    expect(await code(h.advance(c, "ATTEMPTED"))).toBe("NO_EVIDENCE");
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "TICKET_EXPIRED" });
    expect((await h.advance(c, "ATTEMPTED")).rows[0].out_state).toBe("ATTEMPTED");
  });

  it("REDEEMED needs a successful redemption OR a journal observation that PRESENTS the redemption; an unknown redemption goes to REDEEM_UNKNOWN, never to REDEEMED", async () => {
    const { c } = await fresh("AUTHORIZED");
    await h.step(c, "REDEEM", "INTENT", "PENDING");
    await h.step(c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    expect(await code(h.advance(c, "REDEEMED"))).toBe("NO_EVIDENCE");
    expect((await h.advance(c, "REDEEM_UNKNOWN")).rows[0].out_state).toBe("REDEEM_UNKNOWN");
    await h.step(c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", { verdict: "ABSENT_NOT_ESTABLISHED" });
    expect(await code(h.advance(c, "REDEEMED")), "an absence that is not established proves nothing").toBe("NO_EVIDENCE");
    await h.step(c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", { verdict: "REDEEMED_PRESENT" });
    expect((await h.advance(c, "REDEEMED")).rows[0].out_state).toBe("REDEEMED");
  });

  it("an effect that may have happened is never CONFIRMED by an absence of answer: EFFECT_STARTED needs the INTENT, CONFIRMED needs a DEFINITE_OK result, UNCERTAIN a result UNKNOWN", async () => {
    const { c } = await fresh("EFFECT_STARTED");
    expect(await code(h.advance(c, "EFFECT_CONFIRMED"))).toBe("NO_EVIDENCE");
    expect(await code(h.advance(c, "EFFECT_REFUSED"))).toBe("NO_EVIDENCE");
    await h.step(c, "EFFECT", "RESULT", "UNKNOWN", { reason: "no answer" });
    expect(await code(h.advance(c, "EFFECT_CONFIRMED"))).toBe("NO_EVIDENCE");
    expect((await h.advance(c, "EFFECT_UNCERTAIN")).rows[0].out_state).toBe("EFFECT_UNCERTAIN");
  });

  it("BLOCKED and NEEDS_RECONCILIATION take a reason code; the latter writes the reconciliation log; a worker cannot close a delivery; waiting deliveries are not claimable", async () => {
    const { c, eventId } = await fresh("VERIFIED");
    expect(await code(h.advance(c, "BLOCKED"))).toBe("INVALID_INPUT");
    expect(await code(h.advance(c, "BLOCKED", { reason: "lowercase" }))).toBe("INVALID_INPUT");
    expect(await code(h.advance(c, "CLOSED_BY_OPERATOR"))).toBe("OPERATOR_ONLY");
    expect(await code(h.advance(c, "VERIFIED"))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.advance(c, "DONE"))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.advance(c, "NOT_A_STATE"))).toBe("INVALID_INPUT");
    expect((await h.advance(c, "NEEDS_RECONCILIATION", { reason: "REDEEM_UNKNOWN_ABSENCE" })).rows[0].out_state).toBe("NEEDS_RECONCILIATION");
    const log = (await h.owner.query(`SELECT action, reason, actor, evidence FROM ${h.schema}.reconciliation_log WHERE event_id = $1`, [eventId])).rows;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: "OPEN", reason: "REDEEM_UNKNOWN_ABSENCE", actor: c.workerId });
    expect(log[0].evidence).toMatchObject({ fromState: "VERIFIED" });
    expect(await code(h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" })), "no worker step in a state that waits for an operator").toBe("STEP_NOT_ALLOWED");
  });

  it("OPERATOR close: needs a note and evidence, no live claim, a state that can be closed; it is audited and idempotent; a closed delivery is final", async () => {
    const { c, eventId } = await fresh("VERIFIED");
    await h.advance(c, "NEEDS_RECONCILIATION", { reason: "SOME_DIVERGENCE" });
    const ev = { basis: "checked the target's ledger" };
    expect(await code(h.call("operator", "close_delivery", [eventId, "ops-1", "short", ev]))).toBe("INVALID_INPUT");
    expect(await code(h.call("operator", "close_delivery", [eventId, "ops-1", "a long enough note", {}]))).toBe("INVALID_INPUT");
    expect(await code(h.call("operator", "close_delivery", [eventId, "Ops 1", "a long enough note", ev]))).toBe("INVALID_INPUT");
    expect(await code(h.call("operator", "close_delivery", [eventId, "ops-1", "a long enough note", ev])), "the worker's claim is still live").toBe("CLAIM_HELD");
    await h.call("worker", "release_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token]);
    expect((await h.call("operator", "close_delivery", [eventId, "ops-1", "a long enough note", ev])).rows[0].close_delivery).toBe(false);
    expect((await h.call("operator", "close_delivery", [eventId, "ops-1", "a long enough note", ev])).rows[0].close_delivery).toBe(true);
    const log = (await h.owner.query(`SELECT action, actor, note FROM ${h.schema}.reconciliation_log WHERE event_id = $1 ORDER BY seq`, [eventId])).rows;
    expect(log.map((l) => l.action)).toEqual(["OPEN", "CLOSE"]);
    expect(log[1]).toMatchObject({ actor: "ops-1", note: "a long enough note" });
    expect(await h.owner.query(`UPDATE ${h.schema}.deliveries SET version = version + 1 WHERE event_id = $1`, [eventId]).then(() => "ok", (e: Error) => e.message)).toMatch(/final/);
    const live = await fresh("VERIFIED");
    expect(await code(h.call("operator", "close_delivery", [live.eventId, "ops-1", "a long enough note", ev])), "VERIFIED is not closable").toBe("ILLEGAL_TRANSITION");
  });

  /** Brings a delivery to NEEDS_RECONCILIATION through an UNKNOWN redemption, with the journal observation the test asks for, and releases the claim so that an operator may act. */
  const reconcile = async (observation: Record<string, unknown> | (() => Record<string, unknown>) | undefined, opts: { ageMs?: number; observeBeforeRedeem?: boolean } = {}): Promise<{ eventId: string; actionId: string; c: Awaited<ReturnType<DispatcherHarness["claim"]>> }> => {
    const x = await fresh("AUTHORIZED");
    const obs = typeof observation === "function" ? observation() : observation; // built NOW: a read that happens later than the redemption intent
    if (opts.observeBeforeRedeem && obs !== undefined) await h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", obs);
    await h.step(x.c, "REDEEM", "INTENT", "PENDING");
    await h.step(x.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(x.c, "REDEEM_UNKNOWN");
    await h.ageTicket(x.eventId, opts.ageMs ?? 2 * 3_600_000); // the journal window W (1 hour) is counted from the expiry of the ticket
    const late = typeof observation === "function" ? observation() : observation;
    if (!opts.observeBeforeRedeem && late !== undefined) await h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", late);
    await h.advance(x.c, "NEEDS_RECONCILIATION", { reason: "REDEEM_UNKNOWN_ABSENCE" });
    await h.call("worker", "release_delivery_claim", [x.c.eventId, x.c.workerId, x.c.epoch, x.c.token]);
    return x;
  };
  const bump = (eventId: string): Promise<string> => code(h.call("operator", "bump_generation", [eventId, "ops-1", "a reason that is long enough", { basis: "operator read the journal twice, window elapsed" }]));

  it("F2: readAt is an ISO 8601 instant WITH an explicit zone (Z or an offset); a zone-less or odd string is refused at the step, and the same journal gives the same answer in every session TimeZone", async () => {
    for (const [name, readAt] of [["zone-less", "2026-01-01T10:00:00"], ["space instead of T", "2026-01-01 10:00:00Z"], ["date only", "2026-01-01"], ["words", "yesterday-ish"], ["number", 1767261600000], ["null", null], ["zone name", "2026-01-01T10:00:00 Europe/Paris"]] as [string, unknown][]) {
      const x = await fresh("AUTHORIZED");
      expect(await code(h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", { verdict: "ABSENT_ESTABLISHED", complete: true, continuous: true, readAt })), name).toBe("INVALID_INPUT");
    }
    const x = await fresh("AUTHORIZED");
    await h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", { verdict: "ABSENT_NOT_ESTABLISHED", readAt: "2026-01-01T10:00:00.123456+05:30" }); // an offset is fine
    // the same observation, expressed with Z, with an offset, and read under very different session time zones
    for (const zoned of [(d: Date) => d.toISOString(), (d: Date) => new Date(d.getTime() + 5 * 3_600_000).toISOString().replace("Z", "+05:00"), (d: Date) => new Date(d.getTime() - 11 * 3_600_000).toISOString().replace("Z", "-11:00")]) {
      const g = await reconcile(() => absentEstablished(new Date(), { readAt: zoned(new Date()) }));
      for (const tz of ["UTC", "Etc/GMT-14", "Etc/GMT+12", "America/Los_Angeles", "Asia/Kolkata"]) {
        const cl = await h.owner.connect();
        try {
          await cl.query(`SET TimeZone = '${tz}'`); await cl.query("SET DateStyle = 'SQL, DMY'");
          expect((await cl.query(`SELECT ${h.schema}.generation_blockers($1) b`, [g.eventId])).rows[0].b, `${zoned.toString().slice(0, 40)} under ${tz}`).toBeNull();
        } finally { await cl.query("RESET ALL").catch(() => undefined); cl.release(); }
      }
    }
  });

  it("F2 (second layer): generation_blockers itself refuses a zone-less readAt that a raw write put in the journal (it would be read in the session's zone), in every zone", async () => {
    const g = await reconcile(() => absentEstablished());
    const cl = await h.owner.connect();
    try {
      await cl.query("BEGIN"); await cl.query("SET LOCAL session_replication_role = replica");
      await cl.query(`UPDATE ${h.schema}.steps SET detail = jsonb_set(detail, '{readAt}', to_jsonb(to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'))) WHERE event_id = $1 AND kind = 'JOURNAL_OBSERVATION'`, [g.eventId]);
      await cl.query("COMMIT");
    } finally { cl.release(); }
    const ctl = await h.owner.connect(); // control: with a zone (Z) the very same instant is accepted, so only the missing zone is what the answer depends on
    try { await ctl.query("BEGIN"); await ctl.query("SET LOCAL session_replication_role = replica"); await ctl.query(`UPDATE ${h.schema}.steps SET detail = jsonb_set(detail, '{readAt}', to_jsonb(to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || 'Z')) WHERE event_id = $1 AND kind = 'JOURNAL_OBSERVATION'`, [g.eventId]); await ctl.query("COMMIT");
      await ctl.query("SET TimeZone = 'UTC'"); expect((await ctl.query(`SELECT ${h.schema}.generation_blockers($1) b`, [g.eventId])).rows[0].b).toBeNull();
      await ctl.query("BEGIN"); await ctl.query("SET LOCAL session_replication_role = replica"); await ctl.query(`UPDATE ${h.schema}.steps SET detail = jsonb_set(detail, '{readAt}', to_jsonb(to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'))) WHERE event_id = $1 AND kind = 'JOURNAL_OBSERVATION'`, [g.eventId]); await ctl.query("COMMIT");
    } finally { await ctl.query("RESET ALL").catch(() => undefined); ctl.release(); }
    for (const tz of ["UTC", "Etc/GMT-14", "Etc/GMT+12"]) {
      const c2 = await h.owner.connect();
      try { await c2.query(`SET TimeZone = '${tz}'`); expect((await c2.query(`SELECT ${h.schema}.generation_blockers($1) b`, [g.eventId])).rows[0].b, tz).toBe("NON_REDEMPTION_NOT_ESTABLISHED"); } finally { await c2.query("RESET ALL").catch(() => undefined); c2.release(); }
    }
  });

  it("F2: the ticket's expiresAt is an ISO instant with an explicit zone as well (a zone-less expiry is refused)", async () => {
    const x = await fresh("ATTEMPTED");
    await h.step(x.c, "AUTHORIZE", "INTENT", "PENDING"); await h.step(x.c, "AUTHORIZE", "RESULT", "DEFINITE_OK", { status: "AUTHORIZED" });
    const t = ticketFor(x.actionId);
    const zoneless = { ...t, ticket: { ...t.ticket, expiresAt: t.ticketExpires.toISOString().replace("Z", "") } };
    expect(await code(h.advance(x.c, "AUTHORIZED", zoneless))).toBe("TICKET_MISMATCH");
    expect(await code(h.advance(x.c, "AUTHORIZED", t))).toBe("NO_ERROR");
  });

  it("GENERATION: a read dated BEFORE the redemption intent never establishes an absence, even when it is recorded after the intent and long after the ticket expired (the database does not forbid a late intent, so this clause is not redundant with the window)", async () => {
    const x = await fresh("AUTHORIZED");
    await h.ageTicket(x.eventId, 2 * 3_600_000); // expired 2 hours ago: a read taken now already satisfies the window W (1 hour)
    const early = absentEstablished(new Date());
    await sleep(50);
    await h.step(x.c, "REDEEM", "INTENT", "PENDING"); // the intent comes AFTER the read
    await h.step(x.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(x.c, "REDEEM_UNKNOWN");
    await h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", early); // recorded after the intent, but READ before it
    await h.advance(x.c, "NEEDS_RECONCILIATION", { reason: "REDEEM_UNKNOWN_ABSENCE" });
    await h.call("worker", "release_delivery_claim", [x.c.eventId, x.c.workerId, x.c.epoch, x.c.token]);
    expect(await bump(x.eventId)).toBe("NON_REDEMPTION_NOT_ESTABLISHED");
    const ok = await fresh("AUTHORIZED");
    await h.ageTicket(ok.eventId, 2 * 3_600_000);
    await h.step(ok.c, "REDEEM", "INTENT", "PENDING");
    await h.step(ok.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(ok.c, "REDEEM_UNKNOWN");
    await h.step(ok.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished(new Date()));
    await h.advance(ok.c, "NEEDS_RECONCILIATION", { reason: "REDEEM_UNKNOWN_ABSENCE" });
    await h.call("worker", "release_delivery_claim", [ok.c.eventId, ok.c.workerId, ok.c.epoch, ok.c.token]);
    expect(await bump(ok.eventId), "control: the same shape with a read taken after the intent is accepted").toBe("NO_ERROR");
  });

  it("GENERATION: never on the mere absence of a redemption event. It needs an ESTABLISHED absence on record (complete, continuous, read after the window, after the redemption intent) AND an operator decision with evidence; the idempotency key does not change", async () => {
    const none = await reconcile(undefined);
    expect(await bump(none.eventId), "no observation at all").toBe("NON_REDEMPTION_NOT_ESTABLISHED");
    const weak = await reconcile({ verdict: "ABSENT_NOT_ESTABLISHED", reason: "journal gap" });
    expect(await bump(weak.eventId), "an absence that is NOT established").toBe("NON_REDEMPTION_NOT_ESTABLISHED");
    for (const [name, obs, ageMs] of [
      ["incomplete read", () => absentEstablished(new Date(), { complete: false }), undefined], ["discontinuous journal", () => absentEstablished(new Date(), { continuous: false }), undefined],
      ["no readAt", () => { const o = absentEstablished(); delete o["readAt"]; return o; }, undefined], 
      ["readAt in the FUTURE of the step", () => absentEstablished(new Date(Date.now() + 3_600_000)), undefined],
      ["read BEFORE the window elapsed (ticket expired 30 minutes ago, W is 1 hour)", () => absentEstablished(), 30 * 60_000],
    ] as [string, Record<string, unknown> | (() => Record<string, unknown>), number | undefined][]) {
      const x = await reconcile(obs, ageMs === undefined ? {} : { ageMs });
      expect(await bump(x.eventId), name).toBe("NON_REDEMPTION_NOT_ESTABLISHED");
    }
    const g = await reconcile(() => absentEstablished());
    const before = (await h.owner.query(`SELECT idempotency_key FROM ${h.schema}.deliveries WHERE event_id = $1`, [g.eventId])).rows[0].idempotency_key as string;
    expect(await code(h.call("operator", "bump_generation", [g.eventId, "ops-1", "short", { basis: "x" }]))).toBe("INVALID_INPUT");
    expect(await code(h.call("operator", "bump_generation", [g.eventId, "ops-1", "a reason that is long enough", {}]))).toBe("INVALID_INPUT");
    const bumped = (await h.call("operator", "bump_generation", [g.eventId, "ops-1", "a reason that is long enough", { basis: "operator read the journal twice, window elapsed" }])).rows[0];
    expect(bumped.out_generation).toBe(2);
    const after = (await h.owner.query(`SELECT generation, state, action_id, idempotency_key, claim_epoch::int ce FROM ${h.schema}.deliveries WHERE event_id = $1`, [g.eventId])).rows[0];
    expect(after).toMatchObject({ generation: 2, state: "VERIFIED" });
    expect(after.action_id).toBe(bumped.out_action_id);
    expect(after.action_id).not.toBe(g.actionId);
    expect(after.idempotency_key, "the idempotency key is IDENTICAL across generations").toBe(before);
    expect(after.idempotency_key).toBe(deriveIdempotencyKey(g.eventId));
    expect((await h.owner.query(`SELECT decided_by, previous_action_id, new_action_id FROM ${h.schema}.generations WHERE event_id = $1`, [g.eventId])).rows[0]).toMatchObject({ decided_by: "ops-1", previous_action_id: g.actionId, new_action_id: bumped.out_action_id });
    // the new generation is a fresh trail: attempts restart at 1, and the old observation cannot justify a second bump
    const again = await h.claim(g.eventId, "w-gen2");
    await h.step(again, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" });
    await h.advance(again, "VERIFIED").catch(() => undefined);
    expect(await bump(g.eventId)).toBe("ILLEGAL_TRANSITION");
  });

  it("NO NEW GENERATION AFTER A REDEMPTION OR AN EFFECT, and no absence written BEFORE the redemption intent counts (the reviewer's first PoC): the function refuses, and so does the guard trigger for raw SQL as the owner", async () => {
    // an established absence written BEFORE the redeem, then a successful redemption, an effect started, an uncertain effect
    const r = await fresh("AUTHORIZED");
    await h.step(r.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished());
    await h.step(r.c, "REDEEM", "INTENT", "PENDING"); await h.step(r.c, "REDEEM", "RESULT", "DEFINITE_OK", { status: "REDEEMED" });
    await h.advance(r.c, "REDEEMED");
    await h.step(r.c, "EFFECT", "INTENT", "PENDING"); await h.advance(r.c, "EFFECT_STARTED");
    await h.step(r.c, "EFFECT", "RESULT", "UNKNOWN", { reason: "no answer" }); await h.advance(r.c, "EFFECT_UNCERTAIN");
    await h.ageTicket(r.eventId, 2 * 3_600_000);
    await h.advance(r.c, "NEEDS_RECONCILIATION", { reason: "EFFECT_UNCERTAIN_OPEN" });
    await h.call("worker", "release_delivery_claim", [r.c.eventId, r.c.workerId, r.c.epoch, r.c.token]);
    expect(await bump(r.eventId), "redemption and effect on record").toBe("REDEMPTION_OR_EFFECT_ON_RECORD");
    // an absence ESTABLISHED after the fact does not erase them
    const redeemed = await fresh("REDEEMED");
    await h.ageTicket(redeemed.eventId, 2 * 3_600_000);
    await h.advance(redeemed.c, "NEEDS_RECONCILIATION", { reason: "SOME_DIVERGENCE" });
    await h.call("worker", "release_delivery_claim", [redeemed.c.eventId, redeemed.c.workerId, redeemed.c.epoch, redeemed.c.token]);
    expect(await bump(redeemed.eventId), "a successful redemption on record").toBe("REDEMPTION_OR_EFFECT_ON_RECORD");
    // the observation written BEFORE the redemption intent does not establish anything about it
    const early = await reconcile(() => absentEstablished(), { observeBeforeRedeem: true });
    expect(await bump(early.eventId), "observation before the redemption intent").toBe("NON_REDEMPTION_NOT_ESTABLISHED");
    // second layer: raw SQL as the owner cannot start the generation either
    const row = (await h.owner.query(`SELECT run_id, action_digest, action_id FROM ${h.schema}.deliveries WHERE event_id = $1`, [r.eventId])).rows[0];
    const newId = deriveActionId({ runId: row.run_id, actionDigest: row.action_digest, generation: 2 });
    await h.owner.query(`INSERT INTO ${h.schema}.generations (event_id, generation, previous_action_id, new_action_id, decided_by, reason, evidence) VALUES ($1, 2, $2, $3, 'ops-1', 'forced decision for the test', '{"basis":"x"}')`, [r.eventId, row.action_id, newId]);
    expect(await h.owner.query(`UPDATE ${h.schema}.deliveries SET generation = 2, action_id = '${newId}', state = 'VERIFIED', ticket = NULL, ticket_expires_at = NULL, decision_sequence = NULL, block_reason = NULL, version = version + 1 WHERE event_id = $1`, [r.eventId]).then(() => "ok", (e: Error) => e.message)).toMatch(/a new generation is refused: REDEMPTION_OR_EFFECT_ON_RECORD/);
  });

  it("a generation can be created by nobody else: neither a worker function nor raw SQL as the owner (guard: operator decision on record, right states, no ticket, no live claim)", async () => {
    const { eventId, c } = await fresh("VERIFIED");
    await h.advance(c, "BLOCKED", { reason: "TICKET_EXHAUSTED" });
    await h.call("worker", "release_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token]);
    const bump = (set: string): Promise<string> => h.owner.query(`UPDATE ${h.schema}.deliveries SET ${set}, version = version + 1 WHERE event_id = $1`, [eventId]).then(() => "ok", (e: Error) => e.message);
    const newId = deriveActionId({ runId: eventId.split(":")[2]!, actionDigest: (await h.owner.query(`SELECT action_digest FROM ${h.schema}.deliveries WHERE event_id = $1`, [eventId])).rows[0].action_digest, generation: 2 });
    expect(await bump(`generation = 2, action_id = '${newId}', state = 'VERIFIED', block_reason = NULL`)).toMatch(/no recorded operator decision/);
    expect(await bump(`generation = 3`)).toMatch(/generation changes only|check constraint/);
    expect(await bump(`action_id = '${newId}'`)).toMatch(/action id changes only|check constraint/);
  });

  it("the journal, the generations and the reconciliation log are append-only for everyone, owner included; deliveries cannot be deleted or truncated", async () => {
    const { eventId } = await fresh("VERIFIED");
    for (const sql of [
      `UPDATE ${h.schema}.steps SET detail = '{}' WHERE event_id = '${eventId}'`, `DELETE FROM ${h.schema}.steps WHERE event_id = '${eventId}'`, `TRUNCATE ${h.schema}.steps CASCADE`,
      `UPDATE ${h.schema}.reconciliation_log SET note = 'x'`, `DELETE FROM ${h.schema}.reconciliation_log`, `TRUNCATE ${h.schema}.reconciliation_log`,
      `DELETE FROM ${h.schema}.generations`, `TRUNCATE ${h.schema}.generations`, `DELETE FROM ${h.schema}.deliveries WHERE event_id = '${eventId}'`, `TRUNCATE ${h.schema}.deliveries CASCADE`,
      `UPDATE ${h.schema}.config SET journal_window_ms = 60000`, `UPDATE ${h.schema}.schema_info SET version = 9`, `TRUNCATE ${h.schema}.config`, `TRUNCATE ${h.schema}.schema_info`,
    ]) expect(await h.owner.query(sql).then(() => "ok", (e: Error) => e.message), sql).toMatch(/forbidden/);
  });

  it("the hash chain refuses a forged link: a wrong prev_hash, a gap, a duplicate sequence, a step of another generation, and the first step must chain to the zero hash", async () => {
    const { eventId } = await fresh("VERIFIED");
    const ins = (seq: number, prev: string, gen = 1): Promise<string> => h.owner.query(`INSERT INTO ${h.schema}.steps (event_id, seq, generation, kind, phase, outcome, detail, prev_hash, hash) VALUES ($1, $2, $3, 'GATE', 'OBSERVATION', 'OBSERVED', '{}', $4, $5)`, [eventId, seq, gen, prev, "0".repeat(64)]).then(() => "ok", (e: Error) => e.message);
    const last = (await h.owner.query(`SELECT seq, hash FROM ${h.schema}.steps WHERE event_id = $1 ORDER BY seq DESC LIMIT 1`, [eventId])).rows[0];
    expect(await ins(last.seq + 1, "1".repeat(64))).toMatch(/gapless hash chain/);
    expect(await ins(last.seq + 2, last.hash)).toMatch(/gapless hash chain/);
    expect(await ins(last.seq, last.hash)).toMatch(/gapless hash chain|duplicate key/);
    expect(await ins(last.seq + 1, last.hash, 2)).toMatch(/current generation/);
    expect(await ins(last.seq + 1, last.hash)).toBe("ok"); // the right link is accepted, and the database computes the hash itself
    const stored = (await h.owner.query(`SELECT hash FROM ${h.schema}.steps WHERE event_id = $1 AND seq = $2`, [eventId, last.seq + 1])).rows[0].hash;
    expect(stored).not.toBe("0".repeat(64));
  });

  it("isolation levels other than READ COMMITTED are refused by every function", async () => {
    const dl = await h.openDelivery(`iso${++n}`);
    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      const c = await h.pools.worker.connect();
      try {
        await c.query(`BEGIN ISOLATION LEVEL ${level}`);
        const r = await c.query(`SELECT * FROM ${h.schema}.claim_delivery('w-iso', $1, 60000, $2)`, [newToken(), dl.eventId]).then(() => "ok", (e: { detail?: string }) => e.detail);
        expect(r, level).toBe("ISOLATION_LEVEL");
      } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    }
    await sleep(1);
  });
});
