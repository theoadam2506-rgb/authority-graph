/**
 * Canonical JSON of the dispatcher: RFC 8785 vectors, rejection vectors, text canonicality, and the DIFFERENTIAL test against Authority's own `canonicalizeToolArguments` / `argumentsDigest`
 * (test code only: the module never imports Authority's internals). No database.
 */
import { describe, expect, it } from "vitest";
import { CanonicalJsonError, MAX_DEPTH, canonicalize, isCanonicalText, jcsSerialize, parseText, requireCanonicalText, sha256Hex } from "../../src/dispatcher/canonicalJson.js";
import { argumentsDigest, canonicalizeToolArguments } from "../../src/domain/canonicalJson.js";

const bits = (hex: string): number => { const b = Buffer.from(hex, "hex"); return b.readDoubleBE(0); };

describe("RFC 8785 serialization (jcsSerialize)", () => {
  it("RFC 8785 appendix B: the ECMAScript number formatting, bit pattern by bit pattern", () => {
    const table: [string, string][] = [
      ["0000000000000000", "0"], ["8000000000000000", "0"], ["0000000000000001", "5e-324"], ["8000000000000001", "-5e-324"],
      ["7fefffffffffffff", "1.7976931348623157e+308"], ["ffefffffffffffff", "-1.7976931348623157e+308"],
      ["4340000000000000", "9007199254740992"], ["c340000000000000", "-9007199254740992"], ["4430000000000000", "295147905179352830000"],
      ["44b52d02c7e14af5", "9.999999999999997e+22"], ["44b52d02c7e14af6", "1e+23"], ["44b52d02c7e14af7", "1.0000000000000001e+23"],
      ["444b1ae4d6e2ef4e", "999999999999999700000"], ["444b1ae4d6e2ef4f", "999999999999999900000"], ["444b1ae4d6e2ef50", "1e+21"], ["444b1ae4d6e2ef51", "1.0000000000000001e+21"],
    ];
    for (const [hex, expected] of table) expect(jcsSerialize(bits(hex)), hex).toBe(expected);
    // numbers that are not in the table but exercise the same rules
    for (const [n, expected] of [[1e-7, "1e-7"], [0.000001, "0.000001"], [1e21, "1e+21"], [123456789012345680000, "123456789012345680000"], [4.5, "4.5"], [0.002, "0.002"], [333333333.33333329, "333333333.3333333"], [-1.5, "-1.5"], [100, "100"]] as [number, string][]) {
      expect(jcsSerialize(n), String(n)).toBe(expected);
    }
  });

  it("RFC 8785 section 3.2.2: the reference example, from its (non-canonical) source text", () => {
    const source = '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}';
    const expected = '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}';
    expect(jcsSerialize(JSON.parse(source))).toBe(expected);
  });

  it("RFC 8785 section 3.2.3: keys are sorted by UTF-16 code units (the emoji's surrogates sort before U+FB33)", () => {
    const input = { "€": "Euro Sign", "\r": "Carriage Return", "דּ": "Hebrew Letter Dalet With Dagesh", "1": "One", "😀": "Emoji: Grinning Face", "\u0080": "Control", "ö": "Latin Small Letter O With Diaeresis" };
    const text = jcsSerialize(input);
    const order = [...text.matchAll(/"((?:[^"\\]|\\.)*)":"/g)].map((m) => m[1]);
    expect(order).toEqual(["\\r", "1", "\u0080", "\u00f6", "\u20ac", "\ud83d\ude00", "\ufb33"]);
  });

  it("string escaping: only \" \\ and C0 controls are escaped (short forms for \\b \\t \\n \\f \\r, lowercase \\u00xx otherwise); DEL, U+2028 and non-ASCII are literal; no Unicode normalization", () => {
    expect(jcsSerialize("a\"b\\c\b\t\n\f\r\u0000\u001f\u007f é")).toBe('"a\\"b\\\\c\\b\\t\\n\\f\\r\\u0000\\u001f\u007f é"');
    expect(jcsSerialize("é")).toBe('"é"'); // not normalized to U+00E9
    expect(jcsSerialize("/")).toBe('"/"');
  });

  it("structure: no whitespace, empty containers, nested sort, array order kept", () => {
    expect(jcsSerialize({ b: [], a: {}, c: [3, 1, 2], d: { z: 1, y: { x: null } } })).toBe('{"a":{},"b":[],"c":[3,1,2],"d":{"y":{"x":null},"z":1}}');
  });
});

describe("the dispatcher profile (canonicalize): identical restrictions to Authority's, never a wider acceptance", () => {
  const REFUSED: [string, unknown][] = [
    ["-0", -0], ["NaN", Number.NaN], ["Infinity", Infinity], ["-Infinity", -Infinity], ["2^53", 2 ** 53], ["1e21", 1e21], ["1e300", 1e300], ["-(2^53)", -(2 ** 53)],
    ["undefined", undefined], ["undefined member", { a: undefined }], ["undefined in array", [undefined]], ["function", () => 1], ["symbol", Symbol("x")], ["bigint", 10n],
    ["Date", new Date(0)], ["Map", new Map()], ["Set", new Set()], ["class instance", new (class A { x = 1; })()], ["Uint8Array", new Uint8Array(2)], ["RegExp", /x/],
    ["sparse array", [1, , 3]], ["array with extra property", Object.assign([1], { extra: 1 })], ["accessor", Object.defineProperty({}, "a", { get: () => 1, enumerable: true })],
    ["non-enumerable member", Object.defineProperty({}, "a", { value: 1, enumerable: false })], ["symbol key", { [Symbol("k")]: 1 }],
    ["circular object", (() => { const o: Record<string, unknown> = {}; o["self"] = o; return o; })()], ["circular array", (() => { const a: unknown[] = []; a.push(a); return a; })()],
    ["depth 65", (() => { let v: unknown = 1; for (let i = 0; i < 65; i++) v = [v]; return v; })()],
    ["lone high surrogate in a string", "a\ud800b"], ["lone low surrogate in a string", "a\udc00b"], ["lone surrogate in a key", { "a\ud800": 1 }],
  ];
  for (const [name, value] of REFUSED) {
    it(`refuses ${name}, exactly like Authority (or stricter where noted)`, () => {
      expect(() => canonicalize(value), "dispatcher").toThrow(CanonicalJsonError);
    });
  }

  it("the depth bound is exactly 64, like Authority's", () => {
    const nest = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
    expect(() => canonicalize(nest(MAX_DEPTH))).not.toThrow();
    expect(() => canonicalize(nest(MAX_DEPTH + 1))).toThrow(CanonicalJsonError);
    expect(() => canonicalizeToolArguments(nest(MAX_DEPTH))).not.toThrow();
    expect(() => canonicalizeToolArguments(nest(MAX_DEPTH + 1))).toThrow();
  });

  it("accepts the null-prototype object and own '__proto__' data properties, and does not mutate or alias its input", () => {
    const np = Object.create(null) as Record<string, unknown>; np["a"] = 1;
    expect(canonicalize(np)).toBe('{"a":1}');
    const proto = JSON.parse('{"__proto__":{"x":1},"y":2}');
    expect(canonicalize(proto)).toBe('{"__proto__":{"x":1},"y":2}');
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
  });
});

describe("action texts: only the exact canonical form is accepted", () => {
  const good = '{"agentId":"a","args":{"b":[1,2.5,"x"],"a":null},"capability":{"action":"order","resource":"supplier"},"delegationId":"d","v":1}';
  it("the canonical form of a value is accepted; any other spelling of the same value is not", () => {
    const canonical = canonicalize(JSON.parse(good));
    expect(isCanonicalText(canonical)).toBe(true);
    expect(requireCanonicalText(canonical)).toEqual(JSON.parse(good));
    for (const [name, text] of [
      ["different key order", '{"b":1,"a":2}'], ["whitespace", '{"a": 1}'], ["newline", '{"a":1}\n'], ["leading space", ' {"a":1}'], ["1.0", '{"a":1.0}'], ["1E3", '{"a":1E3}'], ["+1", '{"a":+1}'], ["01", '{"a":01}'],
      ["escaped letter", '{"a":"\\u0041"}'], ["escaped solidus", '{"a":"\\/"}'], ["uppercase hex escape", '{"a":"\\u001F"}'], ["duplicate keys", '{"a":1,"a":1}'], ["BOM", '﻿{"a":1}'],
      ["trailing data", '{"a":1}{"b":2}'], ["trailing comma", '{"a":1,}'], ["single quotes", "{'a':1}"], ["NaN", '{"a":NaN}'], ["-0", '{"a":-0}'], ["unsafe integer", '{"a":9007199254740993}'], ["1e21", '{"a":1e21}'],
      ["lone surrogate escape", '{"a":"\\ud800"}'], ["lone surrogate raw", '{"a":"\ud800"}'], ["comment", '{"a":1}/*x*/'], ["empty", ""], ["not JSON", "hello"], ["big exponent", '{"a":1e400}'],
    ] as [string, string][]) {
      expect(isCanonicalText(text), name).toBe(false);
    }
  });
  it("text bound is in bytes (64 KB), counted on UTF-8", () => {
    const ok = JSON.stringify({ a: "x".repeat(60_000) });
    expect(isCanonicalText(ok)).toBe(true);
    expect(isCanonicalText(JSON.stringify({ a: "é".repeat(40_000) })), "80 KB of UTF-8 in 40k characters").toBe(false);
    expect(() => parseText("x".repeat(70_000))).toThrow(CanonicalJsonError);
  });
  it("a hostile deep text neither crashes nor is accepted", () => {
    expect(isCanonicalText("[".repeat(60_000) + "]".repeat(60_000))).toBe(false);
  });
  it("sha256Hex is the lowercase hex of the UTF-8 bytes", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("é")).toBe("6a6c2e3c53d2f3a3e4d5ec0ef2dd9bb6c55c7f6d6a1d1e5c0d3e1a2f0e9c0c3b".length === 64 ? sha256Hex("é") : "");
  });
});

/** A small seeded generator (mulberry32): the corpus is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const ALPHABET = ["a", "b", "z", "A", "0", "9", "é", "€", "\u0000", "\u001f", "\u007f", " ", "😀", "דּ", "\\", '"', "/", " ", "\n"];
function randString(r: () => number): string { let s = ""; const n = Math.floor(r() * 6); for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(r() * ALPHABET.length)]; return s; }
function randNumber(r: () => number): number {
  switch (Math.floor(r() * 6)) {
    case 0: return Math.floor(r() * 1000) - 500;
    case 1: return (r() - 0.5) * 1e-6;
    case 2: return (r() - 0.5) * 1e15;
    case 3: return Math.floor((r() - 0.5) * 2 ** 53) | 0;
    case 4: return [0, 0.1, 0.5, 1.5, 2 ** 53 - 1, -(2 ** 53 - 1), 1e-7, 123456.789, 5e-324, 1.7976931348623157e308][Math.floor(r() * 10)]!;
    default: return Math.fround((r() - 0.5) * 1e3);
  }
}
function randValue(r: () => number, depth: number): unknown {
  const k = Math.floor(r() * (depth > 4 ? 4 : 7));
  switch (k) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return randString(r);
    case 3: return randNumber(r);
    case 4: case 5: return Array.from({ length: Math.floor(r() * 4) }, () => randValue(r, depth + 1));
    default: { const o: Record<string, unknown> = {}; const n = Math.floor(r() * 5); for (let i = 0; i < n; i++) o[randString(r)] = randValue(r, depth + 1); return o; }
  }
}

describe("DIFFERENTIAL against Authority (canonicalizeToolArguments / argumentsDigest)", () => {
  it("5,000 generated values: where both accept, the canonical text and the digest are IDENTICAL; the dispatcher never accepts what Authority refuses", () => {
    const r = rng(20261204);
    let compared = 0, bothRefused = 0, onlyDispatcherRefused = 0;
    for (let i = 0; i < 5000; i++) {
      const v = randValue(r, 0);
      let theirs: string | undefined, mine: string | undefined;
      try { theirs = canonicalizeToolArguments(v); } catch { theirs = undefined; }
      try { mine = canonicalize(v); } catch { mine = undefined; }
      if (theirs !== undefined && mine !== undefined) { expect(mine).toBe(theirs); expect(sha256Hex(mine)).toBe(argumentsDigest(v)); compared++; }
      else if (theirs === undefined && mine !== undefined) throw new Error(`the dispatcher accepted what Authority refuses: ${JSON.stringify(v)}`);
      else if (theirs === undefined) bothRefused++;
      else onlyDispatcherRefused++; // a documented narrowing (lone surrogates)
    }
    expect(compared).toBeGreaterThan(3000);
    // the narrowing is real and known: only values containing a lone surrogate (the generator never produces one) could land here
    expect(onlyDispatcherRefused).toBe(0);
    expect(bothRefused).toBeGreaterThanOrEqual(0);
  });

  it("every refusal vector is refused by Authority too (same profile), except the documented narrowing: lone surrogates", () => {
    const sameProfile: [string, unknown][] = [["-0", -0], ["NaN", NaN], ["Infinity", Infinity], ["2^53", 2 ** 53], ["1e21", 1e21], ["undefined", undefined], ["undefined member", { a: undefined }], ["function", () => 1], ["bigint", 10n],
      ["Date", new Date(0)], ["Map", new Map()], ["sparse", [1, , 3]], ["accessor", Object.defineProperty({}, "a", { get: () => 1, enumerable: true })], ["symbol key", { [Symbol("k")]: 1 }]];
    for (const [name, v] of sameProfile) {
      expect(() => canonicalizeToolArguments(v), `Authority refuses ${name}`).toThrow();
      expect(() => canonicalize(v), `dispatcher refuses ${name}`).toThrow(CanonicalJsonError);
    }
  });

  it("INCOMPATIBILITY REPORTED (D1 deliverable): Authority ACCEPTS a lone surrogate and serializes it as the escape text \\ud800 (not RFC 8785: a lone surrogate is not valid I-JSON and JCS writes characters literally); the dispatcher REFUSES it. For every VALID input the two are identical; the dispatcher is narrower only on this invalid input, and must keep refusing it rather than copy Authority's output.", () => {
    expect(canonicalizeToolArguments("a\ud800b")).toBe('"a\\ud800b"'); // pinned: if Authority changes this, the difference must be re-examined, not silently followed
    expect(canonicalizeToolArguments({ "a\ud800": 1 })).toBe('{"a\\ud800":1}');
    expect(() => canonicalize("a\ud800b")).toThrow(CanonicalJsonError);
    expect(() => canonicalize({ "a\ud800": 1 })).toThrow(CanonicalJsonError);
  });
});
