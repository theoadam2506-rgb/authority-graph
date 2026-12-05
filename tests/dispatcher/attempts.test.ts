/**
 * Attempts and the paths of the design that the first draft made IMPOSSIBLE (cold review of #54, findings 1, 2, 4, 5): attempts numbered per (delivery, generation, kind), distinct semantic steps (intention,
 * result, search for an effect, uncertainty report, dispatch mark), recoverable errors, an uncertain effect found later, and the rule that a redemption and an effect are NEVER attempted twice.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { absentEstablished, code, dispatcherHarness, databaseAvailable, newToken, ticketFor, type Claim, type DispatcherHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("attempts and recoverable paths", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("attempts"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const fresh = async (to?: string): Promise<{ c: Claim; eventId: string; actionId: string }> => {
    const dl = await h.openDelivery(`at${++n}`);
    const c = await h.claim(dl.eventId);
    const actionId = to === undefined ? (await h.owner.query(`SELECT action_id FROM ${h.schema}.deliveries WHERE event_id = $1`, [dl.eventId])).rows[0].action_id as string : (await h.drive(c, to)).actionId;
    return { c, eventId: dl.eventId, actionId };
  };
  const state = async (eventId: string): Promise<string> => (await h.owner.query(`SELECT state FROM ${h.schema}.deliveries WHERE event_id = $1`, [eventId])).rows[0].state as string;
  const attempts = async (eventId: string, kind: string): Promise<[number, string][]> => (await h.owner.query(`SELECT attempt, phase FROM ${h.schema}.steps WHERE event_id = $1 AND kind = $2 ORDER BY seq`, [eventId, kind])).rows.map((r) => [r.attempt as number, r.phase as string]);
  const tail = async (c: Claim): Promise<void> => { // from REPORTED on: the dispatch mark, then DONE
    await h.step(c, "REPORT", "INTENT", "PENDING"); await h.step(c, "REPORT", "RESULT", "DEFINITE_OK"); await h.advance(c, "REPORTED");
    await h.step(c, "DISPATCH_MARK", "INTENT", "PENDING"); await h.step(c, "DISPATCH_MARK", "RESULT", "DEFINITE_OK"); await h.advance(c, "DONE");
  };

  it("REQUIRES_APPROVAL, then authorization: the second AUTHORIZE is attempt 2, the delivery waits in AWAITING_AUTHORITY and then reaches AUTHORIZED with the ticket", async () => {
    const { c, eventId, actionId } = await fresh("ATTEMPTED");
    await h.step(c, "AUTHORIZE", "INTENT", "PENDING");
    await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_REFUSED", { status: "REQUIRES_APPROVAL" });
    expect((await h.advance(c, "AWAITING_AUTHORITY")).rows[0].out_state).toBe("AWAITING_AUTHORITY");
    await h.step(c, "AUTHORIZE", "INTENT", "PENDING"); // Authority is asked AGAIN for the same action id: attempt 2
    await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_OK", { status: "AUTHORIZED" });
    expect((await h.advance(c, "AUTHORIZED", ticketFor(actionId))).rows[0].out_state).toBe("AUTHORIZED");
    expect(await attempts(eventId, "AUTHORIZE")).toEqual([[1, "INTENT"], [1, "RESULT"], [2, "INTENT"], [2, "RESULT"]]);
  });

  it("a NEW TICKET after expiry: AUTHORIZED goes back to ATTEMPTED on a gate that says the ticket expired, Authority is asked again (attempt 2), and the new ticket replaces the old one", async () => {
    const { c, eventId, actionId } = await fresh("AUTHORIZED");
    await h.ageTicket(eventId, 1000); // the database says the ticket expired (a gate that merely SAYS so is not enough: see the F1 tests below)
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "TICKET_EXPIRED" });
    expect((await h.advance(c, "ATTEMPTED")).rows[0].out_state).toBe("ATTEMPTED");
    await h.step(c, "AUTHORIZE", "INTENT", "PENDING");
    await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_OK", { status: "AUTHORIZED" });
    const second = ticketFor(actionId, { fields: { capabilityId: "cap-2" } });
    expect((await h.advance(c, "AUTHORIZED", second)).rows[0].out_state).toBe("AUTHORIZED");
    expect((await h.owner.query(`SELECT ticket->>'capabilityId' cap FROM ${h.schema}.deliveries WHERE event_id = $1`, [eventId])).rows[0].cap).toBe("cap-2");
    expect(await attempts(eventId, "AUTHORIZE")).toEqual([[1, "INTENT"], [1, "RESULT"], [2, "INTENT"], [2, "RESULT"]]);
  });

  it("an UNCERTAIN EFFECT FOUND LATER: the effect is attempted once; after an unknown result the delivery is EFFECT_UNCERTAIN, the coordinator is told (UNCERTAINTY_REPORT), searches at the target (EFFECT_LOOKUP) may be repeated and a receipt moves it to EFFECT_CONFIRMED — never a second effect", async () => {
    const { c, eventId } = await fresh("REDEEMED");
    await h.step(c, "EFFECT", "INTENT", "PENDING"); await h.advance(c, "EFFECT_STARTED");
    await h.step(c, "EFFECT", "RESULT", "UNKNOWN", { reason: "no answer from the target" });
    expect((await h.advance(c, "EFFECT_UNCERTAIN")).rows[0].out_state).toBe("EFFECT_UNCERTAIN");
    await h.step(c, "UNCERTAINTY_REPORT", "INTENT", "PENDING"); await h.step(c, "UNCERTAINTY_REPORT", "RESULT", "DEFINITE_OK");
    // the first search finds nothing: that does not make the effect "not done", and it justifies nothing
    await h.step(c, "EFFECT_LOOKUP", "INTENT", "PENDING"); await h.step(c, "EFFECT_LOOKUP", "RESULT", "UNKNOWN", { found: false });
    expect(await code(h.advance(c, "EFFECT_CONFIRMED"))).toBe("NO_EVIDENCE");
    // the second search finds a result without a receipt: still nothing
    await h.step(c, "EFFECT_LOOKUP", "INTENT", "PENDING"); await h.step(c, "EFFECT_LOOKUP", "RESULT", "DEFINITE_OK", { found: true });
    expect(await code(h.advance(c, "EFFECT_CONFIRMED")), "a found marker without a receipt").toBe("NO_EVIDENCE");
    // the third finds the receipt
    await h.step(c, "EFFECT_LOOKUP", "INTENT", "PENDING"); await h.step(c, "EFFECT_LOOKUP", "RESULT", "DEFINITE_OK", { found: true, receipt: "receipt-123" });
    expect((await h.advance(c, "EFFECT_CONFIRMED")).rows[0].out_state).toBe("EFFECT_CONFIRMED");
    await tail(c);
    expect(await state(eventId)).toBe("DONE");
    expect(await attempts(eventId, "EFFECT_LOOKUP")).toEqual([[1, "INTENT"], [1, "RESULT"], [2, "INTENT"], [2, "RESULT"], [3, "INTENT"], [3, "RESULT"]]);
    expect(await attempts(eventId, "EFFECT")).toEqual([[1, "INTENT"], [1, "RESULT"]]);
  });

  it("an UNCERTAIN EVENT THEN DELIVERED: the coordinator's 'uncertain' mark and 'dispatched' mark are different steps; a delivery that was uncertain can still be marked dispatched", async () => {
    const { c, eventId } = await fresh("AUTHORIZED");
    await h.step(c, "REDEEM", "INTENT", "PENDING"); await h.step(c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(c, "REDEEM_UNKNOWN");
    await h.step(c, "UNCERTAINTY_REPORT", "INTENT", "PENDING"); await h.step(c, "UNCERTAINTY_REPORT", "RESULT", "DEFINITE_OK");
    await h.step(c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", { verdict: "REDEEMED_PRESENT" });
    await h.advance(c, "REDEEMED");
    await h.step(c, "EFFECT", "INTENT", "PENDING"); await h.advance(c, "EFFECT_STARTED");
    await h.step(c, "EFFECT", "RESULT", "DEFINITE_OK", { receipt: "r-9" }); await h.advance(c, "EFFECT_CONFIRMED");
    await tail(c);
    expect(await state(eventId)).toBe("DONE");
    expect(await attempts(eventId, "UNCERTAINTY_REPORT")).toEqual([[1, "INTENT"], [1, "RESULT"]]);
    expect(await attempts(eventId, "DISPATCH_MARK")).toEqual([[1, "INTENT"], [1, "RESULT"]]);
  });

  it("MULTIPLE ATTEMPTS after a recoverable error: the coordinator attempt and Authority's answer may be retried (attempts 1, 2, 3); a retry of an OPEN attempt's intent is the same step; a different intent is a conflict", async () => {
    const { c, eventId } = await fresh("VERIFIED");
    const i1 = await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING");
    expect(await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING"), "a retry of the write of an open intent").toBe(i1);
    expect(await code(h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING", { other: true }))).toBe("STEP_CONFLICT");
    await h.step(c, "OUTBOX_ATTEMPT", "RESULT", "UNKNOWN", { error: "COMMIT_UNCERTAIN" });
    expect(await code(h.advance(c, "ATTEMPTED")), "an unknown attempt is not a recorded attempt").toBe("NO_EVIDENCE");
    await h.step(c, "OUTBOX_ATTEMPT", "INTENT", "PENDING"); await h.step(c, "OUTBOX_ATTEMPT", "RESULT", "DEFINITE_OK", { attempts: 2 });
    expect((await h.advance(c, "ATTEMPTED")).rows[0].out_state).toBe("ATTEMPTED");
    for (let k = 0; k < 2; k++) { await h.step(c, "AUTHORIZE", "INTENT", "PENDING"); await h.step(c, "AUTHORIZE", "RESULT", "UNKNOWN", { code: "BACKEND_UNREACHABLE" }); }
    await h.step(c, "AUTHORIZE", "INTENT", "PENDING"); await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_REFUSED", { status: "DENIED" });
    expect(await attempts(eventId, "OUTBOX_ATTEMPT")).toEqual([[1, "INTENT"], [1, "RESULT"], [2, "INTENT"], [2, "RESULT"]]);
    expect((await attempts(eventId, "AUTHORIZE")).map((a) => a[0])).toEqual([1, 1, 2, 2, 3, 3]);
    expect(await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_REFUSED", { status: "DENIED" }), "the same RESULT again is the same step").toBe((await h.owner.query(`SELECT max(seq)::int s FROM ${h.schema}.steps WHERE event_id = $1`, [eventId])).rows[0].s);
    expect(await code(h.step(c, "AUTHORIZE", "RESULT", "UNKNOWN", { other: 1 }))).toBe("STEP_CONFLICT");
  });

  it("the attempts of a kind are bounded (20): the 21st is refused", async () => {
    const { c } = await fresh("ATTEMPTED");
    for (let k = 0; k < 20; k++) { await h.step(c, "AUTHORIZE", "INTENT", "PENDING"); await h.step(c, "AUTHORIZE", "RESULT", "UNKNOWN", { k }); }
    expect(await code(h.step(c, "AUTHORIZE", "INTENT", "PENDING"))).toBe("NO_FURTHER_ATTEMPT");
  });

  it("NO AUTOMATIC REPLAY: a redemption and an effect are attempted AT MOST ONCE per generation, whatever their outcome (unknown included)", async () => {
    const r = await fresh("AUTHORIZED");
    await h.step(r.c, "REDEEM", "INTENT", "PENDING"); await h.step(r.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    expect(await code(h.step(r.c, "REDEEM", "INTENT", "PENDING")), "a second redemption attempt").toBe("NO_FURTHER_ATTEMPT");
    const e = await fresh("REDEEMED");
    await h.step(e.c, "EFFECT", "INTENT", "PENDING"); await h.advance(e.c, "EFFECT_STARTED");
    await h.step(e.c, "EFFECT", "RESULT", "UNKNOWN", { reason: "no answer" }); await h.advance(e.c, "EFFECT_UNCERTAIN");
    expect(await code(h.step(e.c, "EFFECT", "INTENT", "PENDING")), "a second effect attempt (the step is not even allowed in EFFECT_UNCERTAIN)").toBe("STEP_NOT_ALLOWED");
    const e2 = await fresh("REDEEMED");
    await h.step(e2.c, "EFFECT", "INTENT", "PENDING"); await h.advance(e2.c, "EFFECT_STARTED");
    await h.step(e2.c, "EFFECT", "RESULT", "DEFINITE_REFUSED", { reason: "stale epoch" });
    expect(await code(h.step(e2.c, "EFFECT", "INTENT", "PENDING")), "a second effect attempt after a definite refusal").toBe("NO_FURTHER_ATTEMPT");
  });

  it("the numbering is enforced by the database itself, for raw SQL as the owner: no gap, no repetition, no new attempt while the previous one is open, an INTENT per attempt", async () => {
    const { eventId } = await fresh("ATTEMPTED");
    const last = (await h.owner.query(`SELECT seq, hash FROM ${h.schema}.steps WHERE event_id = $1 ORDER BY seq DESC LIMIT 1`, [eventId])).rows[0] as { seq: number; hash: string };
    const ins = (seq: number, prev: string, kind: string, attempt: number, phase: string, outcome: string): Promise<string> => h.owner.query(`INSERT INTO ${h.schema}.steps (event_id, seq, generation, kind, attempt, phase, outcome, detail, prev_hash, hash) VALUES ($1, $2, 1, $3, $4, $5, $6, '{}', $7, $8)`, [eventId, seq, kind, attempt, phase, outcome, prev, "0".repeat(64)]).then(() => "ok", (e: Error) => e.message);
    expect(await ins(last.seq + 1, last.hash, "AUTHORIZE", 2, "INTENT", "PENDING"), "attempt 2 before attempt 1").toMatch(/numbered 1, 2, 3/);
    expect(await ins(last.seq + 1, last.hash, "AUTHORIZE", 0, "INTENT", "PENDING")).toMatch(/check constraint|numbered/i);
    expect(await ins(last.seq + 1, last.hash, "AUTHORIZE", 1, "RESULT", "UNKNOWN"), "a RESULT without its INTENT").toMatch(/needs the INTENT/);
    expect(await ins(last.seq + 1, last.hash, "GATE", 1, "OBSERVATION", "OBSERVED"), "an observation has no attempt").toMatch(/check constraint/i);
    expect(await ins(last.seq + 1, last.hash, "AUTHORIZE", 1, "INTENT", "PENDING")).toBe("ok");
    const l2 = (await h.owner.query(`SELECT seq, hash FROM ${h.schema}.steps WHERE event_id = $1 ORDER BY seq DESC LIMIT 1`, [eventId])).rows[0] as { seq: number; hash: string };
    expect(await ins(l2.seq + 1, l2.hash, "AUTHORIZE", 1, "INTENT", "PENDING"), "attempt 1 twice").toMatch(/numbered|duplicate key/);
    expect(await ins(l2.seq + 1, l2.hash, "AUTHORIZE", 2, "INTENT", "PENDING"), "attempt 2 while attempt 1 is open").toMatch(/no RESULT yet/);
    expect(await ins(l2.seq + 1, l2.hash, "REDEEM", 2, "INTENT", "PENDING")).toMatch(/numbered/);
  });

  it("REDEEMED_BLOCKED means that NO effect was started: refused when an effect step is on record, by the function and by the guard trigger (raw SQL as the owner)", async () => {
    const ok = await fresh("REDEEMED");
    await h.step(ok.c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "BLOCKED" });
    expect((await h.advance(ok.c, "REDEEMED_BLOCKED")).rows[0].out_state).toBe("REDEEMED_BLOCKED");
    const bad = await fresh("REDEEMED");
    await h.step(bad.c, "EFFECT", "INTENT", "PENDING");
    await h.step(bad.c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "BLOCKED" });
    expect(await code(h.advance(bad.c, "REDEEMED_BLOCKED"))).toBe("EFFECT_ALREADY_STARTED");
    expect(await h.owner.query(`UPDATE ${h.schema}.deliveries SET state = 'REDEEMED_BLOCKED', version = version + 1 WHERE event_id = $1`, [bad.eventId]).then(() => "ok", (e: Error) => e.message)).toMatch(/no effect was started/);
    // the operator may close the first (nothing was started), the second cannot even reach REDEEMED_BLOCKED
    expect(await state(bad.eventId)).toBe("REDEEMED");
  });

  it("a worker cannot keep a delivery away from the operator: no lease renewal in BLOCKED, NEEDS_RECONCILIATION or a final state, by the function and by the guard trigger; no worker transition out of a state that waits for an operator", async () => {
    for (const to of ["BLOCKED", "NEEDS_RECONCILIATION"] as const) {
      const { c, eventId } = await fresh("VERIFIED");
      await h.advance(c, to, { reason: "SOME_REASON" });
      expect(await code(h.call("worker", "renew_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token, 60_000])), to).toBe("NOT_RENEWABLE");
      expect(await h.owner.query(`UPDATE ${h.schema}.deliveries SET lease_expires_at = lease_expires_at + interval '1 hour', version = version + 1 WHERE event_id = $1`, [eventId]).then(() => "ok", (e: Error) => e.message), to).toMatch(/not kept by a lease renewal/);
      expect(await code(h.advance(c, "NEEDS_RECONCILIATION", { reason: "OTHER_REASON" })), to).toBe("OPERATOR_OWNED");
      await h.call("worker", "release_delivery_claim", [c.eventId, c.workerId, c.epoch, c.token]); // releasing is always allowed
      expect(await code(h.call("operator", "close_delivery", [eventId, "ops-1", "a long enough note", { basis: "checked" }]))).toBe("NO_ERROR");
    }
    const done = await fresh("DONE");
    expect(await code(h.call("worker", "renew_delivery_claim", [done.c.eventId, done.c.workerId, done.c.epoch, done.c.token, 60_000]))).toBe("NOT_RENEWABLE");
  });

  it("a REDEEM_UNKNOWN delivery may be marked uncertain and its journal observed, but it is never retried: the only ways out are REDEEMED (a journal that shows it), BLOCKED or NEEDS_RECONCILIATION", async () => {
    const { c } = await fresh("AUTHORIZED");
    await h.step(c, "REDEEM", "INTENT", "PENDING"); await h.step(c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(c, "REDEEM_UNKNOWN");
    expect(await code(h.advance(c, "AUTHORIZED", ticketFor("x")))).not.toBe("NO_ERROR");
    expect(await code(h.advance(c, "EFFECT_STARTED"))).toBe("ILLEGAL_TRANSITION");
    expect(await code(h.advance(c, "REDEEMED"))).toBe("NO_EVIDENCE");
  });

  it("a new generation is refused while a worker still holds a live claim (CLAIM_HELD at the function; the guard trigger refuses it too)", async () => {
    const x = await fresh("AUTHORIZED");
    await h.step(x.c, "REDEEM", "INTENT", "PENDING"); await h.step(x.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(x.c, "REDEEM_UNKNOWN");
    await h.ageTicket(x.eventId, 2 * 3_600_000);
    await h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished());
    await h.advance(x.c, "NEEDS_RECONCILIATION", { reason: "ABSENCE_ESTABLISHED" }); // the claim is NOT released
    expect(await code(h.call("operator", "bump_generation", [x.eventId, "ops-1", "a reason that is long enough", { basis: "read twice" }]))).toBe("CLAIM_HELD");
    await h.call("worker", "release_delivery_claim", [x.c.eventId, x.c.workerId, x.c.epoch, x.c.token]);
    expect(await code(h.call("operator", "bump_generation", [x.eventId, "ops-1", "a reason that is long enough", { basis: "read twice" }]))).toBe("NO_ERROR");
  });

  it("the attempt bound and the INTENT of ITS attempt are enforced by the TRIGGER too (raw SQL as the owner)", async () => {
    const { c, eventId } = await fresh("ATTEMPTED");
    for (let k = 0; k < 20; k++) { await h.step(c, "AUTHORIZE", "INTENT", "PENDING"); await h.step(c, "AUTHORIZE", "RESULT", "UNKNOWN", { k }); }
    const tailRow = async (): Promise<{ seq: number; hash: string }> => (await h.owner.query(`SELECT seq, hash FROM ${h.schema}.steps WHERE event_id = $1 ORDER BY seq DESC LIMIT 1`, [eventId])).rows[0] as { seq: number; hash: string };
    const ins = async (kind: string, attempt: number, phase: string, outcome: string): Promise<string> => { const t = await tailRow(); return h.owner.query(`INSERT INTO ${h.schema}.steps (event_id, seq, generation, kind, attempt, phase, outcome, detail, prev_hash, hash) VALUES ($1, $2, 1, $3, $4, $5, $6, '{}', $7, $8)`, [eventId, t.seq + 1, kind, attempt, phase, outcome, t.hash, "0".repeat(64)]).then(() => "ok", (e: Error) => e.message); };
    expect(await ins("AUTHORIZE", 21, "INTENT", "PENDING"), "attempt 21").toMatch(/no further attempt of AUTHORIZE/);
    expect(await ins("OUTBOX_ATTEMPT", 2, "INTENT", "PENDING"), "attempt 2 after the closed attempt 1").toBe("ok");
    expect(await ins("OUTBOX_ATTEMPT", 3, "RESULT", "UNKNOWN"), "a RESULT for an attempt that has no INTENT, although another attempt has one").toMatch(/needs the INTENT/);
    expect(await ins("REDEEM", 2, "INTENT", "PENDING"), "a second redemption attempt, by raw SQL").toMatch(/numbered|no further attempt/);
  });

  it("an effect that was LOST TRACK OF (the intent is written, the worker died) is declared uncertain through an unknown LOOKUP: a lookup that is refused, or unknown, never confirms the effect even if it carries a receipt", async () => {
    const { c } = await fresh("REDEEMED");
    await h.step(c, "EFFECT", "INTENT", "PENDING"); await h.advance(c, "EFFECT_STARTED"); // the effect was started; no RESULT will ever be written for it
    await h.step(c, "EFFECT_LOOKUP", "INTENT", "PENDING"); await h.step(c, "EFFECT_LOOKUP", "RESULT", "DEFINITE_REFUSED", { receipt: "r-1" });
    expect(await code(h.advance(c, "EFFECT_CONFIRMED")), "a REFUSED lookup with a receipt").toBe("NO_EVIDENCE");
    await h.step(c, "EFFECT_LOOKUP", "INTENT", "PENDING"); await h.step(c, "EFFECT_LOOKUP", "RESULT", "UNKNOWN", { receipt: "r-2" });
    expect(await code(h.advance(c, "EFFECT_CONFIRMED")), "an UNKNOWN lookup with a receipt").toBe("NO_EVIDENCE");
    expect((await h.advance(c, "EFFECT_UNCERTAIN")).rows[0].out_state).toBe("EFFECT_UNCERTAIN"); // an unknown lookup is enough to say: uncertain
  });

  it("a redemption SEEN in Authority's journal, an effect step or a lookup step blocks a new generation even when an established absence is also on record, including steps written by raw SQL", async () => {
    const seen = await fresh("AUTHORIZED");
    await h.step(seen.c, "REDEEM", "INTENT", "PENDING"); await h.step(seen.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
    await h.advance(seen.c, "REDEEM_UNKNOWN");
    await h.ageTicket(seen.eventId, 2 * 3_600_000);
    await h.step(seen.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished()); // an absence ESTABLISHED...
    await h.step(seen.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", { verdict: "REDEEMED_PRESENT" }); // ...and then the redemption is SEEN
    await h.advance(seen.c, "REDEEMED");
    await h.advance(seen.c, "NEEDS_RECONCILIATION", { reason: "SOME_DIVERGENCE" });
    await h.call("worker", "release_delivery_claim", [seen.c.eventId, seen.c.workerId, seen.c.epoch, seen.c.token]);
    expect(await code(h.call("operator", "bump_generation", [seen.eventId, "ops-1", "a reason that is long enough", { basis: "read" }]))).toBe("REDEMPTION_OR_EFFECT_ON_RECORD");
    // effect and lookup steps written by raw SQL on a delivery that never redeemed: still blocking (the rule does not rely on the function layer)
    for (const kind of ["EFFECT", "EFFECT_LOOKUP"]) {
      const x = await fresh("AUTHORIZED");
      await h.step(x.c, "REDEEM", "INTENT", "PENDING"); await h.step(x.c, "REDEEM", "RESULT", "UNKNOWN", { status: "UNKNOWN_OUTCOME" });
      await h.advance(x.c, "REDEEM_UNKNOWN");
      await h.ageTicket(x.eventId, 2 * 3_600_000);
      await h.step(x.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished());
      await h.advance(x.c, "NEEDS_RECONCILIATION", { reason: "ABSENCE_ESTABLISHED" });
      await h.call("worker", "release_delivery_claim", [x.c.eventId, x.c.workerId, x.c.epoch, x.c.token]);
      const t = (await h.owner.query(`SELECT seq, hash FROM ${h.schema}.steps WHERE event_id = $1 ORDER BY seq DESC LIMIT 1`, [x.eventId])).rows[0] as { seq: number; hash: string };
      await h.owner.query(`INSERT INTO ${h.schema}.steps (event_id, seq, generation, kind, attempt, phase, outcome, detail, prev_hash, hash) VALUES ($1, $2, 1, $3, 1, 'INTENT', 'PENDING', '{}', $4, $5)`, [x.eventId, t.seq + 1, kind, t.hash, "0".repeat(64)]);
      expect(await code(h.call("operator", "bump_generation", [x.eventId, "ops-1", "a reason that is long enough", { basis: "read" }])), `a raw ${kind} step`).toBe("REDEMPTION_OR_EFFECT_ON_RECORD");
    }
  });

  // ---- F1 (cold review 2): a ticket that is still redeemable is never given up, and the expiry bound of a generation only grows
  it("F1: a GATE that CLAIMS the ticket expired changes nothing while PostgreSQL considers the ticket valid (TICKET_STILL_VALID); the ticket stays redeemable and its expiry is untouched", async () => {
    const { c, eventId } = await fresh("AUTHORIZED");
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "TICKET_EXPIRED" }); // a lying worker
    const before = (await h.owner.query(`SELECT ticket_expires_at, ticket, version FROM ${h.schema}.deliveries WHERE event_id = $1`, [eventId])).rows[0];
    expect(await code(h.advance(c, "ATTEMPTED"))).toBe("TICKET_STILL_VALID");
    const after = (await h.owner.query(`SELECT ticket_expires_at, ticket, version, state FROM ${h.schema}.deliveries WHERE event_id = $1`, [eventId])).rows[0];
    expect(after.state).toBe("AUTHORIZED");
    expect(after.ticket_expires_at).toEqual(before.ticket_expires_at);
    expect(after.ticket).toEqual(before.ticket);
    expect(after.version).toBe(before.version);
    // the PoC of the review: the replacement ticket (that would expire earlier) cannot be installed either, so the window W is always measured from the LATEST expiry
    expect(await state(eventId)).toBe("AUTHORIZED");
    // and no generation can be bumped from AUTHORIZED
    expect(await code(h.call("operator", "bump_generation", [eventId, "ops-1", "a reason that is long enough", { basis: "x" }]))).not.toBe("NO_ERROR");
  });

  it("F1 (second layer): the guard trigger refuses AUTHORIZED -> ATTEMPTED while the ticket is valid, and a raw replacement of the ticket by one that expires earlier, even for the table owner", async () => {
    const { eventId } = await fresh("AUTHORIZED");
    const msg = async (sql: string, params: unknown[]): Promise<string> => h.owner.query(sql, params).then(() => "ok", (e: Error) => e.message);
    expect(await msg(`UPDATE ${h.schema}.deliveries SET state = 'ATTEMPTED', version = version + 1 WHERE event_id = $1`, [eventId])).toMatch(/has not expired/);
    // an expired ticket may be given up (control) ...
    await h.ageTicket(eventId, 1000);
    expect(await msg(`UPDATE ${h.schema}.deliveries SET state = 'ATTEMPTED', version = version + 1 WHERE event_id = $1`, [eventId])).toBe("ok");
    // ... and a later ticket that expires BEFORE the bound already held is refused (the bound only grows)
    await h.forceState(eventId, "ATTEMPTED", { ticket_expires_at: new Date(Date.now() + 3_600_000) });
    expect(await msg(`UPDATE ${h.schema}.deliveries SET state = 'AUTHORIZED', ticket = '{}'::jsonb, ticket_expires_at = now() + interval '5 minutes', decision_sequence = 1, version = version + 1 WHERE event_id = $1`, [eventId])).toMatch(/only grows/);
  });

  it("F1: advance refuses a replacement ticket that expires before the bound this generation already held (TICKET_EXPIRY_REGRESSED), whatever the history that produced that bound", async () => {
    const { c, eventId, actionId } = await fresh("AUTHORIZED");
    await h.ageTicket(eventId, 1000);
    await h.step(c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "TICKET_EXPIRED" });
    await h.advance(c, "ATTEMPTED");
    await h.step(c, "AUTHORIZE", "INTENT", "PENDING");
    await h.step(c, "AUTHORIZE", "RESULT", "DEFINITE_OK", { status: "AUTHORIZED" });
    await h.forceState(eventId, "ATTEMPTED", { ticket_expires_at: new Date(Date.now() + 3_600_000) }); // a bound further in the future than the new ticket
    expect(await code(h.advance(c, "AUTHORIZED", ticketFor(actionId, { expiresAt: new Date(Date.now() + 600_000) })))).toBe("TICKET_EXPIRY_REGRESSED");
    expect(await code(h.advance(c, "AUTHORIZED", ticketFor(actionId, { expiresAt: new Date(Date.now() + 7_200_000) })))).toBe("NO_ERROR");
  });
});
