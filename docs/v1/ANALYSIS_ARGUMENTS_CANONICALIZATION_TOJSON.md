# Analysis: tool-argument canonicalization depends on key insertion order when an object has an own `toJSON` (Draft, analysis only)

Status: **analysis and characterization tests only. Nothing in `src/` is changed. The engine's canonicalization, the SDK, the event format and the SPEC are untouched; any fix needs the owner's explicit authorization** (a fix changes the input validation of a public method, or the digest of some arguments).
Found by a cold review (an AI agent, not an independent human or external security review) of the dispatcher D1 (#54), which compares its own RFC 8785 canonicalization with Authority's.

## 1. The defect (reproduced; `tests/analysis/canonicalizationToJson.test.ts`)

`canonicalizeToolArguments` (`src/domain/canonicalJson.ts`) validates the value, takes a `structuredClone`, then calls `canonicalizeEx` of `json-canonicalize@3.0.1`. In that library (`dist/index.js`, `serialize`), the first branch is

```js
if (object === null || typeof object !== "object" || object.toJSON != null) { ... buffer += JSON.stringify(object); }
```

so **any object with a non-null `toJSON` property is serialized with `JSON.stringify`: in insertion order, without sorting, and so is everything below it**. Observed (this repository, `main`):

| Value | Authority's text |
|---|---|
| `{toJSON: 1, a: 2}` | `{"toJSON":1,"a":2}` |
| `{a: 2, toJSON: 1}` | `{"a":2,"toJSON":1}` (different text, different `argumentsDigest`) |
| `{a:{toJSON:"x",z:1,b:{y:1,c:2}}}` | `{"a":{"toJSON":"x","z":1,"b":{"y":1,"c":2}}}` (nested keys unsorted too) |
| `{"b":1,"10":1,"2":1,"toJSON":1}` | `{"2":1,"10":1,"b":1,"toJSON":1}` (integer-like keys first) |
| `{toJSON: null, b:1, a:1}` | `{"a":1,"b":1,"toJSON":null}` (a null `toJSON` does not trigger the fallback) |

A `toJSON` that is a function (which `JSON.stringify` would CALL) is refused earlier by `assertJsonValue`, as is an inherited one (plain objects only): only data values reach the fallback.

## 2. Where it matters (code reading, not speculation)

`canonicalizeToolArguments` is used in four places: (a) `argumentsDigest`, computed by `sdk/authority.ts` (`normalize`) from `call.args` at **authorize** and at **redeem** (from the `observed` call); (b) `proof/journalHash.ts` over EVENTS; (c) `proof/attestation.ts` and `proof/replay.ts` over statements; (d) `engine/replayCanonical.ts`. Events and statements have typed fields (no free-form object, see `domain/types.ts`: "no generic Record<string, unknown>"); **the only place where a caller controls arbitrary keys is `call.args`**. So the exposure is the arguments digest of `authorize`/`redeem`. Arguments are never stored: events carry only the hex `arguments_digest` (fingerprint scheme v2), which is never recomputed from stored data (a search of `src/` finds `arguments_digest` only inside the fingerprint segment and the type guards).

## 3. Consequences

| Question | Finding |
|---|---|
| **Tickets** | An agent framework that re-serializes arguments (a different key order) cannot redeem a ticket whose arguments contain a `toJSON` key: `redeem` answers `REFUSED / ARGUMENTS_MISMATCH` (`ticketConsumed: false`; the original order still redeems). Reproduced by `tests/analysis/canonicalizationToJson.test.ts`. **Fail closed.** |
| **Replay of an `authorize`** | A retry with the same arguments in another order is not idempotent: `DENIED / ACTION_ID_REUSED_WITH_DIFFERENT_CALL`. Reproduced. A reliability defect, fail closed. |
| **Bypass** | **None found.** The fallback is `JSON.stringify`, which is injective on JSON data: different values never share a text (5,000 generated values, no collision). The defect is order dependence, not ambiguity. A malicious caller can make its OWN calls fail to match; it cannot make two different argument values share a digest. Not proven for all inputs (a speculative route, not tested: a polluted `Object.prototype.toJSON` would put every object on the fallback path). |
| **Historical journals and signatures** | **Not invalidated.** Digests are opaque hex in events; they are not recomputed from arguments (none are stored); journal hashes and attestations cover typed events (no `toJSON` field). |
| **In-flight tickets** | Tickets live at most 24 hours (`capabilityTtlMs` ≤ 24 h). A fix that changes the digest of `toJSON` arguments would make an in-flight ticket for such arguments unredeemable; a fix that only refuses them changes nothing for existing tickets (they would still redeem with their original order). |
| **Other consumers** | The dispatcher D1 refuses any own `toJSON` (it does not follow Authority); an external system that digests arguments with another RFC 8785 library obtains a DIFFERENT digest for these objects (Authority's output is not RFC 8785 there). |

## 4. Solutions evaluated (none applied)

| | Change | Effect on digests | Public behaviour | Migration / versioning | Assessment |
|---|---|---|---|---|---|
| **A. Refuse an own `toJSON`** in `assertJsonValue` (any depth) | 3 lines + tests | none for any value that is accepted today (values without `toJSON` keep their digest, those with a NULL `toJSON` too, but refusing "any own toJSON" is simpler and safer) | `authorize`/`redeem`/`argumentsDigest` throw `AuthorityInputError` for such arguments (today accepted): **a behaviour change of public input validation** | none: no stored digest is recomputed; in-flight tickets keep working if redeemed with the original order | **Recommended as the minimal fail-closed fix**, if the owner accepts the behaviour change |
| **B. Serialize without the `toJSON` fallback** (own JCS serializer, or a snapshot that the library cannot mistake) | ~40 lines + tests (the dispatcher's `jcsSerialize` is a tested candidate) | **changes** the digest of every argument value with an own non-null `toJSON` (now order independent, RFC 8785) | accepts the same inputs | these digests differ from historical ones: needs either a **new fingerprint scheme version (v3)** in the event format (a public format change, owner decision) or acceptance that in-flight tickets with such arguments become unredeemable (rare, bounded by the 24 h TTL) | Correct if `toJSON` keys must remain legal; heavier |
| **C. Pin or patch `json-canonicalize`** (upstream fix, fork, or a different library) | dependency change | as B for the affected values | none | as B; depends on the maintainers or on a fork | Complement, not a substitute: it cannot be relied on without a test that pins the behaviour |
| **D. Normalise arguments before canonicalizing** (re-create objects in sorted key order) | ~15 lines | as B (order independent) | none | as B | Fragile (the fallback still applies to the subtree and `toJSON` would stay in the output); not recommended |

**Proposed patch for A (NOT applied; shown for review):**

```diff
--- a/src/domain/canonicalJson.ts
+++ b/src/domain/canonicalJson.ts
@@ function assertJsonValue(value: unknown, depth = 0, seen: Set<object> = new Set()): void {
     const prototype = Object.getPrototypeOf(value);
     if (prototype !== Object.prototype && prototype !== null) throw new Error("Tool arguments must use plain JSON objects");
     for (const [key, descriptor] of Object.entries(descriptors)) {
+      if (key === "toJSON") throw new Error("Tool arguments must not contain a toJSON property (its canonical form would depend on key insertion order)");
       if (!("value" in descriptor) || !descriptor.enumerable) throw new Error(`Tool argument ${key} must be an enumerable data property`);
```

with the tests of this PR turned from "pinned current behaviour" into "refused" (the `describe.skip` block states the contract).

## 5. Decisions for the owner

1. **Fix A, B, or neither for now** (the defect is fail-closed and no bypass was found; the dispatcher already refuses such arguments).
2. If B: **is a fingerprint scheme v3 acceptable** (a public event-format change), or are rare unredeemable in-flight tickets acceptable?
3. **Release note / documentation**: state that arguments with a `toJSON` key are not supported until a fix.
4. Whether to open an issue upstream for `json-canonicalize` (a public report: nothing sensitive, no exploit beyond order dependence).

## 6. Limits of this analysis

Static reading of `src/` plus the characterization tests; no fuzzing of the whole engine; no test against a polluted `Object.prototype`; only `json-canonicalize@3.0.1` was examined; the PostgreSQL backend was not exercised separately (the digest is computed before storage and is a plain string there).
