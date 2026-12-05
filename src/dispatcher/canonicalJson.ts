/**
 * Canonical JSON for the dispatcher: RFC 8785 (JCS) serialization, behind a PROFILE that is exactly the one Authority applies to tool arguments.
 *
 * TWO LAYERS, deliberately named apart:
 *  - `jcsSerialize` is the pure RFC 8785 serializer (ECMAScript number formatting, UTF-16 code-unit key order, minimal string escapes). It accepts every finite number (and writes -0 as "0", as the RFC does).
 *  - `canonicalize` is what the dispatcher uses everywhere: the profile first, then `jcsSerialize`. The profile REFUSES what Authority's `canonicalizeToolArguments` refuses (src/domain/canonicalJson.ts):
 *    -0, NaN, Infinity, integers that are not safe integers (so 1e21 and 2^53 are refused, 0.5 and 1.5e-7 are accepted), nesting deeper than 64, circular references, undefined, functions, symbols,
 *    BigInt, class instances, sparse arrays, accessors, hidden or symbol-keyed properties; and, which Authority does NOT check, two NARROWINGS: strings or keys with a lone surrogate (not valid I-JSON), and ANY
 *    property named `toJSON`, own or inherited, (at any depth): Authority's library falls back to JSON.stringify for such objects (insertion order, no key sorting: not RFC 8785, and two equal objects can get different digests).
 *    The profile is therefore NARROWER than RFC 8785 and than Authority's acceptance. For every value it ACCEPTS, Authority produces the same text and digest (differential tests, with toJSON keys, integer-like keys
 *    and insertion-order variations in the corpus); for a value it refuses on those two grounds Authority may accept, and on `toJSON` Authority's own output is order dependent. It is not a second convention,
 *    and it is NOT a claim of equivalence with Authority for every input.
 * `isCanonicalText` answers the only question the dispatcher asks of an action text: "is this text, byte for byte, the canonical form of the JSON value it denotes?". It parses with JSON.parse and compares
 * with the re-serialization, so a text with duplicate keys, a different key order, insignificant whitespace, "1.0", "1E3", "A" escapes, a BOM or any trailing data is NOT canonical.
 */
import { createHash } from "node:crypto";

export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

export const MAX_DEPTH = 64;
/** Same bound as the coordinator's action text. */
export const MAX_TEXT_BYTES = 64 * 1024;

const fail = (why: string): never => { throw new CanonicalJsonError(why); };

function assertWellFormed(s: string, what: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) fail(`${what} contains a lone surrogate`);
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) fail(`${what} contains a lone surrogate`);
  }
}

/** RFC 8785 serialization of a value that has ALREADY been checked (or of any well-formed JSON-like value: see the profile for what the dispatcher accepts). */
export function jcsSerialize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean": return value ? "true" : "false";
    case "number": {
      if (!Number.isFinite(value)) return fail("a JSON number must be finite");
      return String(value); // ECMAScript Number::toString is the format RFC 8785 mandates, and it already writes -0 as "0" (the profile refuses -0 before any serialization)
    }
    case "string": return JSON.stringify(value); // well-formed strings only: JSON.stringify escapes exactly " \\ and C0 controls (\b\t\n\f\r short, others \u00xx lowercase), nothing else
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => jcsSerialize(v)).join(",")}]`;
      const keys = Object.keys(value as object).sort(); // default sort compares UTF-16 code units, which is the order RFC 8785 requires
      return `{${keys.map((k) => `${JSON.stringify(k)}:${jcsSerialize((value as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    default: return fail(`a ${typeof value} is not JSON`);
  }
}

function assertProfile(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > MAX_DEPTH) fail("nesting deeper than 64");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") { assertWellFormed(value, "a string"); return; }
  if (typeof value === "number") {
    if (Object.is(value, -0)) fail("-0 is refused");
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) fail("only finite numbers, and integers within the safe range, are accepted");
    return;
  }
  if (typeof value !== "object") { fail(`a ${typeof value} is not JSON`); return; }
  if (seen.has(value)) fail("circular reference");
  seen.add(value);
  if (Object.getOwnPropertySymbols(value).length > 0) fail("symbol keys are refused");
  // Authority tests `object.toJSON != null`, which also sees an INHERITED property (a polluted Object.prototype or Array.prototype): any `toJSON` visible on the object, own or inherited, is refused.
  if ("toJSON" in value) fail("a toJSON property, own or inherited, is refused (Authority does not canonicalize such objects as RFC 8785)");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const d = descriptors[String(i)];
      if (d === undefined || !("value" in d) || !d.enumerable) fail("arrays must not contain holes, accessors or hidden entries");
      assertProfile(d!.value, depth + 1, seen);
    }
    for (const key of Object.keys(descriptors)) if (key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)) fail("arrays must not have extra properties");
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) fail("only plain objects are accepted");
    for (const [key, d] of Object.entries(descriptors)) {
      assertWellFormed(key, "a key");
      // Authority's canonicalization (json-canonicalize) falls back to JSON.stringify, in INSERTION order and unsorted, for any object with a non-null `toJSON` property: not RFC 8785, and two equal objects
      // can get different digests. The dispatcher refuses such an own property, at any depth, rather than create a second convention or copy that behaviour.
      if (key === "toJSON") fail("an own toJSON property is refused (Authority does not canonicalize such objects as RFC 8785)");
      if (!("value" in d) || !d.enumerable) fail("properties must be enumerable data properties");
      assertProfile(d.value, depth + 1, seen);
    }
  }
  seen.delete(value);
}

/** The dispatcher's canonical form: the profile, then RFC 8785. Throws CanonicalJsonError. */
export function canonicalize(value: unknown): string {
  assertProfile(value, 0, new Set());
  let snapshot: unknown;
  try { snapshot = structuredClone(value); } catch { return fail("the value is not cloneable plain JSON data"); }
  assertProfile(snapshot, 0, new Set());
  return jcsSerialize(snapshot);
}

/** Strict parse of an action text. Refuses what JSON.parse would silently accept and the profile refuses afterwards; the text bound is in BYTES. */
export function parseText(text: string): unknown {
  if (typeof text !== "string") return fail("the text must be a string");
  assertWellFormed(text, "the text");
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) fail("the text exceeds 64 KB");
  if (text.charCodeAt(0) === 0xfeff) fail("a byte order mark is not JSON");
  try { return JSON.parse(text); } catch { return fail("the text is not valid JSON"); }
}

/** True iff `text` is, byte for byte, the canonical form of the value it denotes (and that value satisfies the profile). Never throws. */
export function isCanonicalText(text: string): boolean {
  try { return canonicalize(parseText(text)) === text; } catch { return false; }
}

/** Throws CanonicalJsonError unless the text is canonical; returns the parsed value. */
export function requireCanonicalText(text: string): unknown {
  const value = parseText(text);
  if (canonicalize(value) !== text) fail("the text is not in canonical (RFC 8785) form");
  return value;
}

/** Lowercase hex sha-256 of the UTF-8 bytes: the digest the coordinator fixes at request time and Authority binds to arguments. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
