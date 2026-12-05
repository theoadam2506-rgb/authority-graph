/**
 * The transition table, exhaustively: the SQL helper functions equal the TypeScript tables for EVERY pair, and the guard trigger (second layer, raw SQL as the owner) allows exactly the legal
 * transitions, with a live claim for the ordinary ones and without one for the operator's.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STATES, STEP_KINDS, TRANSITIONS, OPERATOR_OWNED_STATES, TERMINAL_STATES, type DeliveryState } from "../../src/dispatcher/ddl.js";
import { TICKET_FIELDS, dispatcherHarness, databaseAvailable, type DispatcherHarness } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("the transition table", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("trans"); });
  afterAll(async () => { await h?.close(); });

  it("the table itself is coherent: every state is reachable from NEW, terminal states have no exit, and only the documented states wait for an operator", () => {
    const reach = new Set<DeliveryState>(["NEW"]);
    for (let i = 0; i < STATES.length; i++) for (const s of [...reach]) for (const t of TRANSITIONS[s]) reach.add(t);
    expect([...reach].sort()).toEqual([...STATES].sort());
    for (const t of TERMINAL_STATES) expect(TRANSITIONS[t]).toEqual([]);
    expect([...OPERATOR_OWNED_STATES].sort()).toEqual(["BLOCKED", "CLOSED_BY_OPERATOR", "DONE", "NEEDS_RECONCILIATION"]);
    // nothing leads into NEW, and an effect is never started from anywhere but REDEEMED
    for (const s of STATES) expect(TRANSITIONS[s]).not.toContain("NEW");
    for (const s of STATES) if (TRANSITIONS[s].includes("EFFECT_STARTED")) expect(s).toBe("REDEEMED");
    // no path from a state before REDEEMED to an effect state without passing REDEEMED
    const before: DeliveryState[] = ["NEW", "VERIFIED", "ATTEMPTED", "AWAITING_AUTHORITY", "AUTHORIZED", "REDEEM_UNKNOWN"];
    for (const s of before) for (const t of TRANSITIONS[s]) expect(["EFFECT_STARTED", "EFFECT_CONFIRMED", "EFFECT_UNCERTAIN", "REPORTED", "DONE"]).not.toContain(t);
  });

  it("transition_allowed(from, to) in SQL equals the TypeScript table for all 17 x 17 pairs (and unknown states are never allowed)", async () => {
    for (const from of STATES) for (const to of STATES) {
      const r = (await h.owner.query(`SELECT ${h.schema}.transition_allowed($1, $2) ok`, [from, to])).rows[0].ok as boolean;
      expect(r, `${from} -> ${to}`).toBe(TRANSITIONS[from].includes(to));
    }
    expect((await h.owner.query(`SELECT ${h.schema}.transition_allowed('NOPE', 'NEW') a, ${h.schema}.transition_allowed('NEW', 'NOPE') b, ${h.schema}.transition_allowed(NULL, 'NEW') c`)).rows[0]).toEqual({ a: false, b: false, c: false });
  });

  it("step_allowed(kind, phase, state) in SQL equals the TypeScript table for every kind, phase and state", async () => {
    for (const kind of [...Object.keys(STEP_KINDS), "NOPE"]) for (const phase of ["INTENT", "RESULT", "OBSERVATION", "NOPE"]) for (const state of STATES) {
      const spec = (STEP_KINDS as Record<string, { phases: readonly string[]; states: readonly string[] }>)[kind];
      const expected = spec !== undefined && spec.phases.includes(phase) && spec.states.includes(state);
      expect((await h.owner.query(`SELECT ${h.schema}.step_allowed($1, $2, $3) ok`, [kind, phase, state])).rows[0].ok, `${kind}/${phase}/${state}`).toBe(expected);
    }
  });

  /** columns a state needs so that the table's CHECK constraints hold */
  const patchFor = (state: DeliveryState, actionId: string): Record<string, unknown> => {
    const p: Record<string, unknown> = {};
    if (["AUTHORIZED", "REDEEM_UNKNOWN", "REDEEMED", "REDEEMED_BLOCKED", "EFFECT_STARTED", "EFFECT_CONFIRMED", "EFFECT_REFUSED", "EFFECT_UNCERTAIN", "REPORTED", "DONE"].includes(state)) {
      p["ticket"] = JSON.stringify(TICKET_FIELDS(actionId)); p["ticket_expires_at"] = new Date(Date.now() + 600_000); p["decision_sequence"] = 7;
    }
    if (state === "BLOCKED") p["block_reason"] = "SOME_REASON";
    return p;
  };

  it("THE GUARD TRIGGER, for every pair and as the owner (raw SQL): with a LIVE claim exactly the legal worker transitions pass; without one only the operator's closing passes; nothing leaves a final state; generation moves are refused", async () => {
    const dl = await h.openDelivery("tm1");
    const actionId = (await h.owner.query(`SELECT action_id FROM ${h.schema}.deliveries WHERE event_id = $1`, [dl.eventId])).rows[0].action_id as string;
    let checked = 0;
    for (const live of [true, false]) {
      for (const from of STATES) for (const to of STATES) {
        if (to === from) continue;
        const claim = live
          ? { claim_worker_id: "w-t", claim_token_hash: "a".repeat(64), claim_epoch: 1, lease_expires_at: new Date(Date.now() + 600_000), claim_released: false }
          : { claim_worker_id: "w-t", claim_token_hash: "a".repeat(64), claim_epoch: 1, lease_expires_at: new Date(Date.now() - 1000), claim_released: true };
        await h.forceState(dl.eventId, from, { ...claim, ticket: null, ticket_expires_at: null, decision_sequence: null, block_reason: null, ...patchFor(from, actionId), ...(from === "AUTHORIZED" ? { ticket_expires_at: new Date(Date.now() - 60_000) } : {}), version: 100 }); // an AUTHORIZED ticket is EXPIRED here: giving up a valid one is refused by F1 (tested separately)
        const extra = to === "AUTHORIZED" || ["REDEEM_UNKNOWN", "REDEEMED", "REDEEMED_BLOCKED", "EFFECT_STARTED", "EFFECT_CONFIRMED", "EFFECT_REFUSED", "EFFECT_UNCERTAIN", "REPORTED", "DONE"].includes(to)
          ? `, ticket = COALESCE(ticket, '${JSON.stringify(TICKET_FIELDS(actionId))}'::jsonb), ticket_expires_at = COALESCE(ticket_expires_at, now() + interval '10 minutes'), decision_sequence = COALESCE(decision_sequence, 7)` : "";
        const block = to === "BLOCKED" ? ", block_reason = 'SOME_REASON'" : ", block_reason = NULL";
        const res = await h.owner.query(`UPDATE ${h.schema}.deliveries SET state = $2, version = version + 1${extra}${block} WHERE event_id = $1`, [dl.eventId, to]).then(() => "ok", (e: Error) => e.message);
        const legal = TRANSITIONS[from].includes(to);
        const operatorOnly = to === "CLOSED_BY_OPERATOR" || (to === "VERIFIED" && from !== "NEW");
        const expectedOk = !TERMINAL_STATES.includes(from) && legal && (live ? !operatorOnly : to === "CLOSED_BY_OPERATOR");
        expect(res === "ok", `${live ? "live" : "no"} claim: ${from} -> ${to} => ${res}`).toBe(expectedOk);
        checked++;
      }
    }
    expect(checked).toBe(2 * STATES.length * (STATES.length - 1));
  }, 180_000);

  it("the identity of a delivery is immutable, the version advances by one, and a state change cannot smuggle a claim change", async () => {
    const dl = await h.openDelivery("tm2");
    const c = await h.claim(dl.eventId);
    const upd = (set: string): Promise<string> => h.owner.query(`UPDATE ${h.schema}.deliveries SET ${set} WHERE event_id = $1`, [dl.eventId]).then(() => "ok", (e: Error) => e.message);
    expect(await upd("run_id = 'x', version = version + 1")).toMatch(/immutable|check constraint|foreign key/);
    expect(await upd("coordinator_epoch = 9, version = version + 1")).toMatch(/immutable/);
    expect(await upd("created_at = now(), version = version + 1")).toMatch(/immutable/);
    expect(await upd("action_digest = repeat('b', 64), version = version + 1")).toMatch(/immutable|foreign key|check/);
    expect(await upd("version = version + 2")).toMatch(/exactly one/);
    expect(await upd("version = version")).toMatch(/exactly one/);
    expect(await upd("claim_epoch = claim_epoch + 2, version = version + 1")).toMatch(/exactly one|epoch/);
    expect(await upd("claim_worker_id = 'thief', version = version + 1")).toMatch(/keeps its holder/);
    expect(await upd("lease_expires_at = lease_expires_at - interval '1 second', version = version + 1")).toMatch(/never shortens/);
    expect(await upd("claim_released = false, claim_epoch = claim_epoch + 1, version = version + 1")).toMatch(/live claim cannot be taken over/);
    expect(c.epoch).toBe(1);
  });
});
