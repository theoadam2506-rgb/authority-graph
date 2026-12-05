/**
 * Behaviours that the first mutation pass showed to be UNPINNED (each test below kills at least one mutant that survived), plus hand-written ORACLES for the two tables so that a mutation of the table
 * cannot hide behind a test that compares the code with itself.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CanonicalJsonError, canonicalize, jcsSerialize, parseText, requireCanonicalText } from "../../src/dispatcher/canonicalJson.js";
import { STEP_KINDS, TRANSITIONS } from "../../src/dispatcher/ddl.js";
import { deriveActionId } from "../../src/dispatcher/ids.js";
import { TICKET_FIELDS, absentEstablished, actionFor, code, dispatcherHarness, databaseAvailable, newToken, sleep, type DispatcherHarness } from "./harness.js";

describe("canonical JSON: layers that each have to hold on their own", () => {
  it("the serializer alone refuses what is not JSON (the profile is not the only guard): non-finite numbers, undefined, functions, symbols, BigInt; and writes -0 as 0", () => {
    for (const v of [Number.NaN, Infinity, -Infinity, undefined, () => 1, Symbol("x"), 10n]) expect(() => jcsSerialize(v), String(typeof v)).toThrow(CanonicalJsonError);
    expect(jcsSerialize(-0)).toBe("0");
    expect(jcsSerialize([-0, 0, 1e-7])).toBe("[0,0,1e-7]");
  });
  it("a circular structure is reported as CIRCULAR (not as a depth overflow)", () => {
    const o: Record<string, unknown> = {}; o["self"] = o;
    expect(() => canonicalize(o)).toThrow(/circular/);
    const a: unknown[] = []; a.push(a);
    expect(() => canonicalize(a)).toThrow(/circular/);
  });
  it("requireCanonicalText refuses a parseable but non-canonical text and returns the value of a canonical one", () => {
    expect(() => requireCanonicalText('{"b":1,"a":2}')).toThrow(/canonical/);
    expect(() => requireCanonicalText('{"a": 1}')).toThrow(/canonical/);
    expect(requireCanonicalText('{"a":1,"b":2}')).toEqual({ a: 1, b: 2 });
  });
  it("parseText names its reasons: a byte order mark, a raw lone surrogate, size, invalid JSON", () => {
    expect(() => parseText("﻿{}")).toThrow(/byte order mark/);
    expect(() => parseText('{"a":"\ud800"}')).toThrow(/lone surrogate/);
    expect(() => parseText("x".repeat(70_000))).toThrow(/64 KB/);
    expect(() => parseText("{")).toThrow(/not valid JSON/);
    expect(() => parseText(5 as never)).toThrow(/must be a string/);
  });
});

/** The expected tables, written by hand from the design (DISPATCHER_D1.md): an oracle independent of the code under test. */
const EXPECTED_TRANSITIONS: Record<string, string[]> = {
  NEW: ["VERIFIED", "BLOCKED"], VERIFIED: ["ATTEMPTED", "BLOCKED", "NEEDS_RECONCILIATION"], ATTEMPTED: ["AUTHORIZED", "AWAITING_AUTHORITY", "BLOCKED", "NEEDS_RECONCILIATION"],
  AWAITING_AUTHORITY: ["AUTHORIZED", "BLOCKED", "NEEDS_RECONCILIATION"], AUTHORIZED: ["REDEEMED", "REDEEM_UNKNOWN", "ATTEMPTED", "BLOCKED", "NEEDS_RECONCILIATION"],
  REDEEM_UNKNOWN: ["REDEEMED", "BLOCKED", "NEEDS_RECONCILIATION"], REDEEMED: ["EFFECT_STARTED", "REDEEMED_BLOCKED", "NEEDS_RECONCILIATION"], REDEEMED_BLOCKED: ["NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR"],
  EFFECT_STARTED: ["EFFECT_CONFIRMED", "EFFECT_REFUSED", "EFFECT_UNCERTAIN"], EFFECT_CONFIRMED: ["REPORTED"], EFFECT_REFUSED: ["NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR"],
  EFFECT_UNCERTAIN: ["EFFECT_CONFIRMED", "NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR"], REPORTED: ["DONE"], DONE: [], BLOCKED: ["NEEDS_RECONCILIATION", "CLOSED_BY_OPERATOR", "VERIFIED"],
  NEEDS_RECONCILIATION: ["CLOSED_BY_OPERATOR", "VERIFIED"], CLOSED_BY_OPERATOR: [],
};
const EXPECTED_STEPS: Record<string, { phases: string[]; states: string[] }> = {
  GATE: { phases: ["OBSERVATION"], states: ["NEW", "VERIFIED", "ATTEMPTED", "AWAITING_AUTHORITY", "AUTHORIZED", "REDEEM_UNKNOWN", "REDEEMED", "EFFECT_UNCERTAIN"] },
  OUTBOX_ATTEMPT: { phases: ["INTENT", "RESULT"], states: ["VERIFIED"] }, AUTHORIZE: { phases: ["INTENT", "RESULT"], states: ["ATTEMPTED", "AWAITING_AUTHORITY"] }, REDEEM: { phases: ["INTENT", "RESULT"], states: ["AUTHORIZED"] },
  JOURNAL_OBSERVATION: { phases: ["OBSERVATION"], states: ["AUTHORIZED", "REDEEM_UNKNOWN"] }, EFFECT: { phases: ["INTENT", "RESULT"], states: ["REDEEMED", "EFFECT_STARTED"] },
  EFFECT_LOOKUP: { phases: ["INTENT", "RESULT"], states: ["EFFECT_STARTED", "EFFECT_UNCERTAIN"] }, REPORT: { phases: ["INTENT", "RESULT"], states: ["EFFECT_CONFIRMED"] },
  UNCERTAINTY_REPORT: { phases: ["INTENT", "RESULT"], states: ["REDEEM_UNKNOWN", "EFFECT_UNCERTAIN"] }, DISPATCH_MARK: { phases: ["INTENT", "RESULT"], states: ["REPORTED"] },
};
describe("the tables equal the hand-written oracles", () => {
  it("TRANSITIONS and STEP_KINDS are exactly the ones the design lists (a mutation of the table is not hidden by comparing it with itself)", () => {
    expect(JSON.parse(JSON.stringify(TRANSITIONS))).toEqual(EXPECTED_TRANSITIONS);
    expect(JSON.parse(JSON.stringify(STEP_KINDS))).toEqual(EXPECTED_STEPS);
  });
});

const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("SQL behaviours that were unpinned", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("killers"); });
  afterAll(async () => { await h?.close(); });
  let n = 0;
  const fresh = async (to?: string) => {
    const dl = await h.openDelivery(`k${++n}`);
    const c = await h.claim(dl.eventId);
    if (to !== undefined) await h.drive(c, to);
    return { c, ...dl };
  };
  const owner = (sql: string, params: unknown[] = []): Promise<string> => h.owner.query(sql, params as never[]).then(() => "ok", (e: Error) => e.message);

  it("the registry refuses, at the FUNCTION, text that is not JSON (typed INVALID_INPUT), and at the TABLE (as the owner) a text that does not hash to its digest, non-JSON text, and non-object JSON", async () => {
    const sha = (t: string): string => createHash("sha256").update(t, "utf8").digest("hex");
    expect(await code(h.call("ingest", "register_action", ["k0", sha("not json"), "not json"]))).toBe("INVALID_INPUT");
    expect(await owner(`INSERT INTO ${h.schema}.actions (run_id, action_digest, action_text) VALUES ('k0', $1, '{"a":1}')`, ["0".repeat(64)])).toMatch(/check constraint|violates/i);
    expect(await owner(`INSERT INTO ${h.schema}.actions (run_id, action_digest, action_text) VALUES ('k0', $1, 'not json')`, [sha("not json")])).toMatch(/valid JSON/);
    expect(await owner(`INSERT INTO ${h.schema}.actions (run_id, action_digest, action_text) VALUES ('k0', $1, '[1]')`, [sha("[1]")])).toMatch(/JSON object/);
  });

  it("a delivery inserted as the owner with a FORGED action id or idempotency key is refused by the table (the database does not rely on its own functions)", async () => {
    const a = actionFor("kf");
    await h.call("ingest", "register_action", ["kf", a.digest, a.text]);
    const ev = "coordinator:v1:kf:RUN_APPROVED_DECIDED";
    const good = deriveActionId({ runId: "kf", actionDigest: a.digest, generation: 1 });
    const ins = (action: string, idem: string): Promise<string> => owner(`INSERT INTO ${h.schema}.deliveries (event_id, run_id, action_digest, coordinator_epoch, action_id, idempotency_key) VALUES ($1, 'kf', $2, 1, $3, $4)`, [ev, a.digest, action, idem]);
    const idemGood = (await h.owner.query(`SELECT ${h.schema}.derive_idempotency_key($1) k`, [ev])).rows[0].k as string;
    expect(await ins(`disp1-${"0".repeat(64)}`, idemGood)).toMatch(/check constraint|violates/i);
    expect(await ins(good, `disp1-idem-${"0".repeat(64)}`)).toMatch(/check constraint|violates/i);
    expect(await ins(good, idemGood)).toBe("ok");
  });

  it("FENCING by epoch alone: the right worker with the right token but an OLD epoch is refused", async () => {
    const dl = await h.openDelivery(`k${++n}`);
    const first = await h.claim(dl.eventId, "w-same");
    await h.forceExpire(dl.eventId);
    const token = first.token;
    const second = (await h.call("worker", "claim_delivery", ["w-same", token, 60_000, dl.eventId])).rows[0];
    expect(Number(second.out_epoch)).toBe(first.epoch + 1);
    expect(await code(h.call("worker", "record_step", [dl.eventId, "w-same", first.epoch, token, "GATE", "OBSERVATION", "OBSERVED", "{}"]))).toBe("STALE_FENCING");
    expect(await code(h.call("worker", "renew_delivery_claim", [dl.eventId, "w-same", first.epoch, token, 60_000]))).toBe("STALE_FENCING");
    expect(await code(h.call("worker", "record_step", [dl.eventId, "w-same", Number(second.out_epoch), token, "GATE", "OBSERVATION", "OBSERVED", "{}"]))).toBe("NO_ERROR");
  });

  it("claim_delivery(NULL) SKIPS a delivery locked by another uncommitted claim instead of waiting for it (no waiting queue behind a slow claimer)", async () => {
    const hh = await dispatcherHarness("skiplock");
    try {
      const a = await hh.openDelivery("s1"); const b = await hh.openDelivery("s2");
      const holder = await hh.pools.worker.connect();
      try {
        await holder.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const mine = await holder.query(`SELECT * FROM ${hh.schema}.claim_delivery('w-holder', $1, 60000, NULL)`, [newToken()]); // locks the oldest row, not committed
        expect(mine.rows[0].out_event).toBe(a.eventId);
        const other = await Promise.race([hh.call("worker", "claim_delivery", ["w-other", newToken(), 60_000, null]), sleep(4000).then(() => "BLOCKED")]);
        expect(other).not.toBe("BLOCKED");
        expect((other as { rows: { out_event: string }[] }).rows[0]!.out_event).toBe(b.eventId);
      } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
    } finally { await hh.close(); }
  });

  it("EVERY API function refuses REPEATABLE READ and SERIALIZABLE, as its own role, before anything else", async () => {
    const calls: [keyof typeof h.pools, string, string][] = [
      ["ingest", "register_action", "$1, $2, $3"], ["worker", "open_delivery", "$1, $2, $3, 1"], ["worker", "claim_delivery", "$1, $2, 100, NULL"], ["worker", "renew_delivery_claim", "$1, $1, 1, $2, 100"],
      ["worker", "release_delivery_claim", "$1, $1, 1, $2"], ["worker", "record_step", "$1, $1, 1, $2, 'GATE', 'OBSERVATION', 'OBSERVED', '{}'"], ["worker", "advance", "$1, $1, 1, $2, 'BLOCKED', 'X_Y_Z', NULL, NULL, NULL"],
      ["operator", "close_delivery", "$1, 'ops-1', 'a long enough note', '{\"basis\":\"x\"}'"], ["operator", "bump_generation", "$1, 'ops-1', 'a long enough reason', '{\"basis\":\"x\"}'"],
    ];
    for (const [family, fn, args] of calls) for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      const c = await h.pools[family].connect();
      try {
        await c.query(`BEGIN ISOLATION LEVEL ${level}`);
        const r = await c.query(`SELECT * FROM ${h.schema}.${fn}(${args})`, ["coordinator:v1:iso:RUN_APPROVED_DECIDED", newToken(), "{}"].slice(0, Math.max(...[...args.matchAll(/\$(\d)/g)].map((m) => Number(m[1]))) || 0)).then(() => "ok", (e: { detail?: string }) => e.detail);
        expect(r, `${fn} under ${level}`).toBe("ISOLATION_LEVEL");
      } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    }
  });

  it("EVIDENCE IS USED ONCE even when the kind would match again: an EFFECT intent that started the effect cannot also declare it uncertain; a mark that is not DISPATCHED does not justify DONE", async () => {
    const e = await fresh("EFFECT_STARTED");
    expect(await code(h.advance(e.c, "EFFECT_UNCERTAIN")), "the intent was consumed by EFFECT_STARTED").toBe("NO_EVIDENCE");
    const r = await fresh("REPORTED");
    await h.step(r.c, "DISPATCH_MARK", "INTENT", "PENDING");
    await h.step(r.c, "DISPATCH_MARK", "RESULT", "UNKNOWN", { reason: "the coordinator did not answer" });
    expect(await code(h.advance(r.c, "DONE")), "an UNKNOWN mark is not a dispatch").toBe("NO_EVIDENCE");
  });

  it("a step is allowed only where the ORACLE table says (checked through record_step in the states a delivery really reaches)", async () => {
    const v = await fresh("VERIFIED");
    for (const [kind, phase] of [["EFFECT", "INTENT"], ["REDEEM", "INTENT"], ["AUTHORIZE", "INTENT"], ["REPORT", "INTENT"], ["DISPATCH_MARK", "INTENT"], ["UNCERTAINTY_REPORT", "INTENT"], ["EFFECT_LOOKUP", "INTENT"], ["JOURNAL_OBSERVATION", "OBSERVATION"]] as const) {
      expect(await code(h.step(v.c, kind, phase, phase === "INTENT" ? "PENDING" : "OBSERVED")), `${kind} in VERIFIED`).toBe("STEP_NOT_ALLOWED");
    }
    const a = await fresh("AUTHORIZED");
    expect(await code(h.step(a.c, "OUTBOX_ATTEMPT", "INTENT", "PENDING")), "an attempt in AUTHORIZED").toBe("STEP_NOT_ALLOWED");
    expect(await code(h.step(a.c, "EFFECT", "INTENT", "PENDING")), "an effect in AUTHORIZED").toBe("STEP_NOT_ALLOWED");
  });

  it("a worker cannot move a delivery that waits for an operator, nor start a new generation: OPERATOR_OWNED, even with an unused gate step", async () => {
    const x = await fresh("VERIFIED");
    await h.step(x.c, "GATE", "OBSERVATION", "OBSERVED", { verdict: "OK" });
    await h.advance(x.c, "NEEDS_RECONCILIATION", { reason: "SOME_DIVERGENCE" });
    expect(await code(h.advance(x.c, "VERIFIED"))).toBe("OPERATOR_OWNED");
    expect(await code(h.advance(x.c, "BLOCKED", { reason: "SOME_REASON" }))).toBe("OPERATOR_OWNED");
  });

  it("a BLOCKED delivery may start a new generation only for TICKET_EXHAUSTED, and only with an ESTABLISHED absence on record", async () => {
    const ev = { basis: "operator read the journal twice after the window" };
    const other = await fresh("AUTHORIZED");
    await h.ageTicket(other.eventId, 2 * 3_600_000);
    await h.step(other.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished());
    await h.advance(other.c, "BLOCKED", { reason: "SOME_OTHER_REASON" });
    await h.call("worker", "release_delivery_claim", [other.c.eventId, other.c.workerId, other.c.epoch, other.c.token]);
    expect(await code(h.call("operator", "bump_generation", [other.eventId, "ops-1", "a long enough reason", ev]))).toBe("ILLEGAL_TRANSITION");
    const ex = await fresh("AUTHORIZED");
    await h.advance(ex.c, "BLOCKED", { reason: "TICKET_EXHAUSTED" });
    await h.call("worker", "release_delivery_claim", [ex.c.eventId, ex.c.workerId, ex.c.epoch, ex.c.token]);
    expect(await code(h.call("operator", "bump_generation", [ex.eventId, "ops-1", "a long enough reason", ev])), "no established absence on record").toBe("NON_REDEMPTION_NOT_ESTABLISHED");
    const ok = await fresh("AUTHORIZED");
    await h.ageTicket(ok.eventId, 2 * 3_600_000);
    await h.step(ok.c, "JOURNAL_OBSERVATION", "OBSERVATION", "OBSERVED", absentEstablished());
    await h.advance(ok.c, "BLOCKED", { reason: "TICKET_EXHAUSTED" });
    await h.call("worker", "release_delivery_claim", [ok.c.eventId, ok.c.workerId, ok.c.epoch, ok.c.token]);
    expect((await h.call("operator", "bump_generation", [ok.eventId, "ops-1", "a long enough reason", ev])).rows[0]!.out_generation).toBe(2);
  });

  it("the hash chain starts at the zero hash: a first step with another prev_hash is refused, the right one accepted", async () => {
    const dl = await h.openDelivery(`k${++n}`);
    const ins = (prev: string): Promise<string> => owner(`INSERT INTO ${h.schema}.steps (event_id, seq, generation, kind, phase, outcome, detail, prev_hash, hash) VALUES ($1, 1, 1, 'GATE', 'OBSERVATION', 'OBSERVED', '{}', $2, $3)`, [dl.eventId, prev, "0".repeat(64)]);
    expect(await ins("1".repeat(64))).toMatch(/zero hash/);
    expect(await ins("0".repeat(64))).toBe("ok");
  });

  it("a ticket is accepted by AUTHORIZED only through advance with the ticket of THIS action: a ticket planted by raw SQL on another state is refused (ticket changes only with a state change)", async () => {
    const x = await fresh("VERIFIED");
    expect(await owner(`UPDATE ${h.schema}.deliveries SET ticket = $2::jsonb, ticket_expires_at = now() + interval '1 hour', decision_sequence = 1, version = version + 1 WHERE event_id = $1`, [x.eventId, JSON.stringify(TICKET_FIELDS("whatever"))])).toMatch(/ticket changes only with a state change/);
  });

  it("an audit tamper only the REVERSE direction detects: a role OUTSIDE the four becomes a member of the owner role (the key to the schema)", async () => {
    const { auditDispatcherSchema } = await import("../../src/dispatcher/index.js");
    const extra = `dx_extra_${Math.random().toString(36).slice(2, 8)}`;
    await h.owner.query(`CREATE ROLE ${extra} NOLOGIN`);
    try {
      expect((await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, { enforcementPointId: "ep-dispatcher-test" })).join("\n")).toBe("");
      await h.owner.query(`GRANT ${h.ownerRole} TO ${extra}`);
      expect((await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, { enforcementPointId: "ep-dispatcher-test" })).join("\n")).toMatch(/is a member of the owner role|member of the owner/);
    } finally { await h.owner.query(`REVOKE ${h.ownerRole} FROM ${extra}`).catch(() => undefined); await h.owner.query(`DROP ROLE ${extra}`).catch(() => undefined); }
  });
});
