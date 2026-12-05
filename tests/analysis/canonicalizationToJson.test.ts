/**
 * CHARACTERIZATION of a defect of Authority's tool-argument canonicalization (analysis PR: nothing in src/ is changed). `canonicalizeToolArguments` delegates to `json-canonicalize@3.0.1`, which, for any
 * object whose `toJSON` property is not null (`object.toJSON != null`), falls back to `JSON.stringify(object)` for that WHOLE subtree: insertion order, keys not sorted. These tests PIN the current behaviour
 * (so that a change, a fix included, is noticed and examined) and show its consequences through the public SDK. The tests under `describe.skip` state the CONTRACT a fix should satisfy; they are not run.
 * See docs/v1/ANALYSIS_ARGUMENTS_CANONICALIZATION_TOJSON.md.
 */
import { describe, expect, it } from "vitest";
import { argumentsDigest, canonicalizeToolArguments } from "../../src/domain/canonicalJson.js";
import { call, setup } from "../sdk/harness.js";

const obj = (entries: [string, unknown][]): Record<string, unknown> => { const o: Record<string, unknown> = {}; for (const [k, v] of entries) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); return o; };

describe("PINNED CURRENT BEHAVIOUR: an own non-null toJSON switches the whole subtree to insertion order", () => {
  it("two equal objects get different texts and digests depending on the insertion order of their keys", () => {
    const a = obj([["toJSON", 1], ["a", 2]]), b = obj([["a", 2], ["toJSON", 1]]);
    expect(canonicalizeToolArguments(a)).toBe('{"toJSON":1,"a":2}');
    expect(canonicalizeToolArguments(b)).toBe('{"a":2,"toJSON":1}');
    expect(argumentsDigest(a)).not.toBe(argumentsDigest(b));
    expect(JSON.stringify(Object.entries(a).sort())).toBe(JSON.stringify(Object.entries(b).sort())); // the same data
  });
  it("the fallback covers the WHOLE subtree under the object that carries toJSON (nested keys are unsorted too), at any depth, inside arrays as well", () => {
    expect(canonicalizeToolArguments({ a: { toJSON: "x", z: 1, b: { y: 1, c: 2 } } })).toBe('{"a":{"toJSON":"x","z":1,"b":{"y":1,"c":2}}}');
    expect(canonicalizeToolArguments([{ k: { toJSON: false, z: 1, a: 2 } }])).toBe('[{"k":{"toJSON":false,"z":1,"a":2}}]');
    expect(canonicalizeToolArguments({ z: { y: 1, x: 2 }, a: { toJSON: 0 } })).toBe('{"a":{"toJSON":0},"z":{"x":2,"y":1}}'); // siblings OUTSIDE the toJSON subtree are still sorted
  });
  it("integer-like keys are ordered ascending first by JSON.stringify, other keys in insertion order", () => {
    expect(canonicalizeToolArguments(JSON.parse('{"b":1,"10":1,"2":1,"toJSON":1}'))).toBe('{"2":1,"10":1,"b":1,"toJSON":1}');
  });
  it("a NULL toJSON does not trigger the fallback (RFC 8785 order); neither does a missing one", () => {
    expect(canonicalizeToolArguments(obj([["toJSON", null], ["b", 1], ["a", 1]]))).toBe('{"a":1,"b":1,"toJSON":null}');
    expect(canonicalizeToolArguments({ b: 1, a: 1 })).toBe('{"a":1,"b":1}');
  });
  it("a toJSON that is a FUNCTION (which the fallback would CALL) is refused before canonicalization, an inherited one too: only DATA values reach the fallback", () => {
    expect(() => canonicalizeToolArguments({ toJSON: () => 1 })).toThrow();
    expect(() => canonicalizeToolArguments(Object.create({ toJSON: 1 }))).toThrow();
  });
  it("no COLLISION was found: different values never share a text (the fallback is JSON.stringify, injective on JSON data); the defect is order dependence, not ambiguity", () => {
    let seed = 99;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const keys = ["toJSON", "a", "b", "10", "2", "z"];
    const seen = new Map<string, string>();
    for (let i = 0; i < 5000; i++) {
      const n = 1 + Math.floor(rnd() * 5);
      const entries: [string, unknown][] = [];
      for (let j = 0; j < n; j++) { const k = keys[Math.floor(rnd() * keys.length)]!; if (!entries.some(([x]) => x === k)) entries.push([k, rnd() < 0.5 ? Math.floor(rnd() * 3) : rnd() < 0.5 ? "s" : { q: Math.floor(rnd() * 2) }]); }
      const v = obj(entries);
      const text = canonicalizeToolArguments(v);
      const normalized = JSON.stringify(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)));
      const prior = seen.get(text);
      if (prior !== undefined) expect(prior, `a text must denote ONE value: ${text}`).toBe(normalized);
      seen.set(text, normalized);
    }
    expect(seen.size).toBeGreaterThan(1000);
  });
});

describe("CONSEQUENCES through the public SDK (fail closed, but not deterministic)", () => {
  it("the same arguments with another KEY ORDER are refused at redemption (ARGUMENTS_MISMATCH, the ticket is not consumed); the original order redeems", async () => {
    const s = await setup();
    const a = await s.authority.authorize(call("a1", { args: obj([["toJSON", 1], ["a", 2]]) }));
    if (a.status !== "AUTHORIZED") throw new Error("not authorized");
    expect(await s.authority.redeem(a.ticket, call("a1", { args: obj([["a", 2], ["toJSON", 1]]) }))).toEqual({ status: "REFUSED", reason: "ARGUMENTS_MISMATCH", ticketConsumed: false });
    expect((await s.authority.redeem(a.ticket, call("a1", { args: obj([["toJSON", 1], ["a", 2]]) }))).status).toBe("REDEEMED");
  });
  it("a retry of authorize with the same arguments in another order is NOT idempotent: it is denied as a different call", async () => {
    const s = await setup();
    expect((await s.authority.authorize(call("a2", { args: obj([["toJSON", 1], ["a", 2]]) }))).status).toBe("AUTHORIZED");
    expect(await s.authority.authorize(call("a2", { args: obj([["a", 2], ["toJSON", 1]]) }))).toEqual({ status: "DENIED", reason: "ACTION_ID_REUSED_WITH_DIFFERENT_CALL" });
  });
  it("without toJSON the order does not matter (control)", async () => {
    const s = await setup();
    const a = await s.authority.authorize(call("a3", { args: obj([["b", 1], ["a", 2]]) }));
    if (a.status !== "AUTHORIZED") throw new Error("not authorized");
    expect((await s.authority.redeem(a.ticket, call("a3", { args: obj([["a", 2], ["b", 1]]) }))).status).toBe("REDEEMED");
  });
});

// The contract a fix must satisfy (NOT run: the engine is unchanged in this PR). Either the input is refused, or the output is order independent and RFC 8785.
describe.skip("TARGET CONTRACT of a fix (not run)", () => {
  it("an own toJSON is refused (fix A) OR the digest does not depend on the insertion order (fix B)", () => {
    const a = obj([["toJSON", 1], ["a", 2]]), b = obj([["a", 2], ["toJSON", 1]]);
    let refused = false;
    try { canonicalizeToolArguments(a); } catch { refused = true; }
    if (!refused) expect(canonicalizeToolArguments(a)).toBe(canonicalizeToolArguments(b));
    expect(refused || argumentsDigest(a) === argumentsDigest(b)).toBe(true);
  });
});
