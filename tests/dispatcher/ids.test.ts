/**
 * Deterministic identifiers: independent vectors (computed with Python's hashlib, not with this code), domain separation, injectivity, validation, and the proof that TypeScript and SQL
 * derive THE SAME ids (the database recomputes them and never accepts one from a caller).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdentifierError, deriveActionId, deriveIdempotencyKey, decisionEventId, runIdOfEvent, assertEventId } from "../../src/dispatcher/ids.js";
import { sha256Hex } from "../../src/dispatcher/canonicalJson.js";
import { dispatcherHarness, databaseAvailable, type DispatcherHarness } from "./harness.js";

const D = "a".repeat(64);
describe("vectors (independent computation)", () => {
  it("action ids", () => {
    expect(deriveActionId({ runId: "run-1", actionDigest: D, generation: 1 })).toBe("disp1-f5287be721dea93c08ec19831ec56ac7e9ba735153504ab34eca5e6241cc41c6");
    expect(deriveActionId({ runId: "run-1", actionDigest: D, generation: 2 })).toBe("disp1-4b9cd413b4c386128488275f17e8a3b704b1e7e4edce12ff31568b4d750e4245");
    expect(deriveActionId({ runId: "run-1", actionDigest: D, generation: 3 })).toBe("disp1-9906eeeaa60dea00ebd8fb71055ccd6d910b9f0b51c67dab58478eeb86ada209");
    expect(deriveActionId({ runId: "Run.2_x", actionDigest: "0123456789abcdef".repeat(4), generation: 2147483647 })).toBe("disp1-bb3bd220196f4669859f50cbfd36f2271816337360edf307a443f33fd4053fda");
  });
  it("idempotency keys", () => {
    expect(deriveIdempotencyKey("coordinator:v1:run-1:RUN_APPROVED_DECIDED")).toBe("disp1-idem-973ddeccde858307a3e2fdafea6ab00b2f84886e62b1a1d5e0272f4acf1c57b4");
    expect(deriveIdempotencyKey(decisionEventId("Run.2_x"))).toBe("disp1-idem-1de7b9ac1aea21c1498800ec224b1ec04097c56f7a6b59533402f7ab099f413f");
  });
});

describe("contract properties", () => {
  it("the idempotency key does not depend on the generation (no second effect after a re-authorization); the action id depends on every field", () => {
    const base = { runId: "run-1", actionDigest: D, generation: 1 };
    const a = deriveActionId(base);
    expect(new Set([a, deriveActionId({ ...base, generation: 2 }), deriveActionId({ ...base, runId: "run-2" }), deriveActionId({ ...base, actionDigest: "b".repeat(64) })]).size).toBe(4);
    expect(deriveIdempotencyKey(decisionEventId("run-1"))).toBe(deriveIdempotencyKey(decisionEventId("run-1")));
    expect(deriveIdempotencyKey(decisionEventId("run-1"))).not.toBe(deriveIdempotencyKey(decisionEventId("run-2")));
  });
  it("DOMAIN SEPARATION: the two derivations never meet, and neither equals a bare hash of its inputs or of the other domain's formula", () => {
    const ev = decisionEventId("run-1");
    const idem = deriveIdempotencyKey(ev);
    const act = deriveActionId({ runId: "run-1", actionDigest: D, generation: 1 });
    expect(idem.startsWith("disp1-idem-")).toBe(true);
    expect(act.startsWith("disp1-") && !act.startsWith("disp1-idem-")).toBe(true);
    expect(idem).not.toBe(act);
    expect(idem).not.toBe(`disp1-idem-${sha256Hex(ev)}`); // no un-tagged hash
    expect(act).not.toBe(`disp1-${sha256Hex(`run-1\0${D}\0${1}`)}`);
    // the same bytes under the other domain tag give another hash
    expect(sha256Hex(`authority-dispatcher:v1:idem\0${ev}`)).not.toBe(sha256Hex(`authority-dispatcher:v1:action\0${ev}`));
  });
  it("INJECTIVITY: fields cannot slide across the NUL separators (every field excludes NUL), and generation 1/11/111 never collide with a digest or run id suffix", () => {
    const seen = new Set<string>();
    const runs = ["a", "a-1", "a-11", "ab", "a.b"];
    const digests = ["0".repeat(64), "1".repeat(64), `${"0".repeat(63)}1`];
    for (const runId of runs) for (const actionDigest of digests) for (const generation of [1, 2, 11, 111, 1111]) {
      const id = deriveActionId({ runId, actionDigest, generation });
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    expect(seen.size).toBe(runs.length * digests.length * 5);
    expect(() => deriveActionId({ runId: "a\0b", actionDigest: D, generation: 1 })).toThrow(IdentifierError);
  });
  it("validation: a malformed input is refused, never normalized", () => {
    for (const runId of ["", " a", "a ", "a:b", "Aé", "a/b", "-a", ".a", "a".repeat(129), "a\nb"]) expect(() => deriveActionId({ runId, actionDigest: D, generation: 1 }), JSON.stringify(runId)).toThrow(IdentifierError);
    for (const actionDigest of ["", "A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`, ` ${"a".repeat(63)}`]) expect(() => deriveActionId({ runId: "r", actionDigest, generation: 1 })).toThrow(IdentifierError);
    for (const generation of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => deriveActionId({ runId: "r", actionDigest: D, generation })).toThrow(IdentifierError);
    for (const eventId of ["", "coordinator:v1:r:RUN_REJECTED", "coordinator:v2:r:RUN_APPROVED_DECIDED", "coordinator:v1::RUN_APPROVED_DECIDED", "coordinator:v1:r:RUN_APPROVED_DECIDED:x", "x"]) expect(() => assertEventId(eventId), eventId).toThrow(IdentifierError);
    expect(runIdOfEvent("coordinator:v1:run-1:RUN_APPROVED_DECIDED")).toBe("run-1");
  });
});

const available = await databaseAvailable();
describe.skipIf(!available)("TypeScript and SQL derive the same identifiers", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("ids"); });
  afterAll(async () => { await h?.close(); });
  it("500 random tuples: the SQL functions equal the TypeScript ones", async () => {
    let seed = 7;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-";
    for (let i = 0; i < 500; i++) {
      const runId = `${chars[Math.floor(rnd() * 62)]}${Array.from({ length: Math.floor(rnd() * 20) }, () => chars[Math.floor(rnd() * chars.length)]).join("")}`;
      const digest = Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(rnd() * 16)]).join("");
      const generation = 1 + Math.floor(rnd() * 2147483646);
      const r = await h.owner.query(`SELECT ${h.schema}.derive_action_id($1, $2, $3) a, ${h.schema}.derive_idempotency_key($4) k`, [runId, digest, generation, decisionEventId(runId)]);
      expect(r.rows[0].a).toBe(deriveActionId({ runId, actionDigest: digest, generation }));
      expect(r.rows[0].k).toBe(deriveIdempotencyKey(decisionEventId(runId)));
    }
  });
  it("the database NEVER accepts an id from a caller: open_delivery has no id parameter, and a table CHECK refuses a forged action id or idempotency key even as the owner", async () => {
    const d = await h.openDelivery("ids-1");
    const forged = async (set: string): Promise<string> => h.owner.query(`UPDATE ${h.schema}.deliveries SET ${set}, version = version + 1 WHERE event_id = $1`, [d.eventId]).then(() => "ok", (e: Error) => e.message);
    expect(await forged("action_id = 'disp1-' || repeat('0', 64)")).toMatch(/check constraint|identity|violates|dispatcher:/i);
    expect(await forged("idempotency_key = 'disp1-idem-' || repeat('0', 64)")).toMatch(/check constraint|identity|violates|dispatcher:/i);
    const stored = (await h.owner.query(`SELECT action_id, idempotency_key FROM ${h.schema}.deliveries WHERE event_id = $1`, [d.eventId])).rows[0];
    expect(stored.action_id).toBe(deriveActionId({ runId: "ids-1", actionDigest: d.digest, generation: 1 }));
    expect(stored.idempotency_key).toBe(deriveIdempotencyKey(d.eventId));
  });
});
