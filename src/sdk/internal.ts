/**
 * SDK internals that are NOT part of the public contract.
 *
 * Nothing here is exported from `index.ts`, mentioned by a public type, or reachable from the declarations of the public surface (checked by
 * tests/sdk/publicTypeSurface.test.ts). The D1 prototype (one transaction, one lock, one journal read per authorize()) is attached to the parts a backend
 * builds through a WeakMap instead of a member of `BackendParts`, so the public `Backend` / `BackendParts` types are exactly what they were.
 */
import type { SingleSnapshotAuthorization, SingleSnapshotTimings } from "../storage/singleSnapshot.js";
import { AuthorityConfigError } from "./types.js";

const singleSnapshots = new WeakMap<object, SingleSnapshotAuthorization>();

/** Attaches the D1 single-snapshot implementation to a backend's parts (PostgreSQL only) and returns the same parts. */
export function attachSingleSnapshot<T extends object>(parts: T, implementation: SingleSnapshotAuthorization): T {
  singleSnapshots.set(parts, implementation);
  return parts;
}
export function singleSnapshotOf(parts: object): SingleSnapshotAuthorization | undefined {
  return singleSnapshots.get(parts);
}

/** Test/benchmark hook: timings of the single-snapshot critical section. */
let observer: ((timings: SingleSnapshotTimings) => void) | undefined;
export function observeSingleSnapshot(fn: ((timings: SingleSnapshotTimings) => void) | undefined): void {
  observer = fn;
}
export function notifySingleSnapshot(timings: SingleSnapshotTimings): void {
  observer?.(timings);
}

export type AuthorizeSnapshotMode = "sequential" | "single";

/**
 * AUTHORITY_AUTHORIZE_SNAPSHOT selects the protocol of authorize(): unset, empty or `sequential` (the default) or `single` (D1 prototype, PostgreSQL only).
 * Any other value is a configuration error, thrown (never silently ignored: a typo must not leave the default protocol in place unnoticed).
 * With the in-memory backend `single` has no effect (there is no lock to take): the sequential protocol runs.
 */
export function authorizeSnapshotMode(env: NodeJS.ProcessEnv = process.env): AuthorizeSnapshotMode {
  const value = env["AUTHORITY_AUTHORIZE_SNAPSHOT"];
  if (value === undefined || value === "" || value === "sequential") return "sequential";
  if (value === "single") return "single";
  throw new AuthorityConfigError(`AUTHORITY_AUTHORIZE_SNAPSHOT must be unset, "sequential" or "single" (got ${JSON.stringify(value)})`);
}
